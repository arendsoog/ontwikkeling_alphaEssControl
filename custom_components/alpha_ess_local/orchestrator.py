"""Wires storage.py/schedule.py into real measurements and coordinators.

Port of the measurement/orchestration parts of AlphaESSControl.c's main
loop: `CalculatePower`'s 5-minute PV/battery/grid sampling and averaging,
`DoHourlyWork`/`DoDailyWork`'s "recompute the schedule"/"recompute the
weighted estimates" triggers, and `ReadPricesAndEstimates`/`ReadEstimates`'s
combining of price + solar + house-load-estimate sources into one Day ready
for the scheduler.

Deliberately does **not** include `CheckAndSetChargingMode` — no dispatch
write ever happens here. This is Phase 7a: real-time measurement, storage,
and schedule computation only, fully live-testable since nothing here
writes to the inverter. The write-capable control loop is a later, separate
phase (see the plan doc).
"""

from __future__ import annotations

import copy
import glob
import math
import os
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field, replace
from datetime import date, datetime, timedelta
from functools import partial
from typing import TYPE_CHECKING, Any

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import UnitOfPower
from homeassistant.core import HomeAssistant
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers import restore_state
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed
from homeassistant.util import dt as dt_util

from . import dispatch, storage
from .api import AlphaEssLocalApiClientAuthenticationError, AlphaEssLocalApiClientError
from .const import (
    CONF_ALLOW_PROVIDER_CONTROL_HOURS,
    CONF_APPLY_VAT_ON_RETURN,
    CONF_CONTROL_ENABLED,
    CONF_EXTRA_PV_CONTROL_ENABLED,
    CONF_EXTRA_PV_MODBUS_ADDRESS,
    CONF_EXTRA_PV_MODBUS_HUB,
    CONF_EXTRA_PV_MODBUS_OFF_VALUE,
    CONF_EXTRA_PV_MODBUS_ON_VALUE,
    CONF_EXTRA_PV_MODBUS_SLAVE,
    CONF_EXTRA_PV_POWER_CAPACITY,
    CONF_INVERTER_NOMINAL_POWER,
    CONF_NETWORK_USE_FEE_LOW,
    CONF_NETWORK_USE_FEE_NORMAL,
    CONF_PEAK_LOAD_THIS_MONTH_ENTITY,
    CONF_PERSIST_DAILY_CHARGE_LIMIT,
    CONF_PROVIDER_RETURN_FEE,
    CONF_PROVIDER_USE_FEE,
    CONF_PV_POWER,
    CONF_USABLE_BATTERY_CAPACITY,
    CONF_VAT_PERCENTAGE,
    DEFAULT_ALLOW_PROVIDER_CONTROL_HOURS,
    DEFAULT_APPLY_VAT_ON_RETURN,
    DEFAULT_CONTROL_ENABLED,
    DEFAULT_DAILY_MIN_PROFIT,
    DEFAULT_EXTRA_PV_CONTROL_ENABLED,
    DEFAULT_EXTRA_PV_MODBUS_ADDRESS,
    DEFAULT_EXTRA_PV_MODBUS_OFF_VALUE,
    DEFAULT_EXTRA_PV_MODBUS_ON_VALUE,
    DEFAULT_EXTRA_PV_MODBUS_SLAVE,
    DEFAULT_MAX_GRID_LOAD,
    DEFAULT_MAX_SOC_NEGATIVE_PRICE,
    DEFAULT_MAX_SOC_POSITIVE_PRICE,
    DEFAULT_MIN_SOC_DISCHARGE,
    DEFAULT_NETWORK_USE_FEE,
    DEFAULT_PERSIST_DAILY_CHARGE_LIMIT,
    DEFAULT_PROVIDER_RETURN_FEE,
    DEFAULT_PROVIDER_USE_FEE,
    DEFAULT_VAT_PERCENTAGE,
    DOMAIN,
    LOGGER,
    PLAN_MAX_AGE,
    PLAN_WAIT,
    PRICE_SOURCE_YESTERDAY,
    STARTUP_GRACE,
)
from .consumers import consumer_options, excluded_power_entities
from .data import (
    MAX_FIVE_MINS,
    MAX_HOURS,
    SOC_MAX,
    SOC_MAX_BATTERY,
    SOC_MAX_CHARGE_ON_GRID,
    SOC_MAX_CHARGE_PROVIDER,
    SOC_MIN,
    SOC_MIN_DISCHARGE_AFTER,
    Charge,
    Day,
    Earning,
    FiveMin,
    Hour,
)
from .extra_pv import extra_pv_options, extra_pv_power_entities, extra_pv_switches
from .meter import GridMeter, configured_grid_meter, tariff_from_state
from .prices import mk_return_price, mk_use_price
from .protocol import DispatchMode, DispatchParam
from .schedule import (
    ScheduleConfig,
    battery_empty_after,
    scenario_percentiles,
    solar_reservation,
)
from .schedule import set_schedule as run_scheduler
from .storage import HourMean
from .time_slots import fixed_hours, slot_at

if TYPE_CHECKING:
    # Deferred to break the coordinator.py <-> orchestrator.py import cycle
    # (coordinator.py imports helpers from here for the solar hour_correction
    # wiring) — these are only ever used as type hints, never at runtime.
    from .coordinator import AlphaEssLocalDataUpdateCoordinator, AlphaEssLocalPricesCoordinator
    from .coordinator import AlphaEssLocalSolarCoordinator as SolarCoordinator

# Wh; floor applied to the house-load estimate fed into the scheduler, so a
# thin/absent history never produces an implausibly-confident near-zero
# estimate. Lives here (not storage.py) — it's how an *estimate consumer*
# treats the data, not something storage.py itself needs to know.
MIN_SIGMA_WH = 200


# A time slot's cutoff when it sets no SOC and the plan has another action
# this hour (as _finalise_schedule would set it, with the default limits).
_SLOT_DEFAULT_CUTOFF = {
    Charge.CHARGING_ON_GRID: SOC_MAX_CHARGE_ON_GRID,
    Charge.CHARGING_ON_PV: SOC_MAX,
    Charge.CHARGING_DISCHARGE: SOC_MIN_DISCHARGE_AFTER,
    Charge.NO_CHARGING: SOC_MIN,
    Charge.NO_DISCHARGING: SOC_MAX,
}


def get_db_path(hass: HomeAssistant, entry: ConfigEntry) -> str:
    """The per-inverter SQLite file storage.py reads/writes.

    Keyed by `entry.unique_id` (host:port, set by config_flow.py) rather
    than `entry.entry_id` (a random ID HA generates fresh on every add), so
    removing and re-adding the integration against the same inverter picks
    its existing history back up instead of starting from an empty
    database. Falls back to entry_id for the rare case of no unique_id
    (e.g. entries predating this, or in tests).
    """
    safe_id = re.sub(r"[^A-Za-z0-9_.-]", "_", entry.unique_id or entry.entry_id)
    return hass.config.path(f"alpha_ess_local_{safe_id}.db")


def migrate_legacy_db_if_needed(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Adopt a pre-existing history file left over from before db paths were
    keyed by host:port (previously keyed by entry_id, a random ID HA
    generates fresh on every add -- so removing and re-adding the
    integration orphaned the old history under a name the new entry could
    never guess on its own).

    Best-effort and conservative, since this is blind file-based recovery:
    only touches files that don't already belong to another currently
    configured entry, and only acts when exactly one such orphan exists --
    with more than one, guessing which inverter it belonged to would risk
    silently merging two different inverters' histories, so it's left
    alone (and logged) for the user to sort out by hand instead. Must run
    (via executor) before anything reads/writes this entry's db.
    """
    new_path = get_db_path(hass, entry)
    if os.path.exists(new_path):
        return

    claimed_paths = {
        get_db_path(hass, other)
        for other in hass.config_entries.async_entries(DOMAIN)
        if other.entry_id != entry.entry_id
    }
    orphans = [
        path
        for path in glob.glob(hass.config.path("alpha_ess_local_*.db"))
        if path not in claimed_paths
    ]
    if len(orphans) == 1:
        LOGGER.info("Adopting existing AlphaESSControl history file %s as %s", orphans[0], new_path)
        os.rename(orphans[0], new_path)
    elif len(orphans) > 1:
        LOGGER.warning(
            "Found %d orphaned AlphaESSControl history files and can't tell which (if "
            "any) belongs to this inverter, so none were adopted: %s",
            len(orphans),
            orphans,
        )


def hour_correction_from_mean(
    mean: dict[int, HourMean] | None,
) -> dict[int, tuple[float, float]] | None:
    """Extract solar.py's {hour: (factor, offset)} shape from a retrieve_mean_data result."""
    if not mean:
        return None
    return {hour: (entry.solar_factor, entry.solar_offset) for hour, entry in mean.items()}


def _nearest_priced(price_day: Day, index: int) -> Hour | None:
    """The priced hour nearest to `index` (the earlier one on a tie)."""
    for distance in range(1, MAX_HOURS):
        for candidate in (index - distance, index + distance):
            if 0 <= candidate < MAX_HOURS and price_day.hour[candidate].valid:
                return price_day.hour[candidate]
    return None


def merge_day_sources(
    target_date: date,
    price_day: Day,
    solar_day: Day,
    house_load: dict[int, HourMean] | None,
) -> Day:
    """Port of ReadPricesAndEstimates/ReadEstimates's combining step.

    Builds one fresh Day for target_date, carrying over price/earning fields
    from price_day, solar fields from solar_day, and house-load estimates
    from `house_load` (storage.retrieve_mean_data's output) — floored at
    MIN_SIGMA_WH, defaulting to that floor when no history exists yet
    (matching the original's "no database history" default path).
    """
    day = Day(year=target_date.year, mon=target_date.month, day=target_date.day)

    for i in range(MAX_HOURS):
        target = day.hour[i]
        price_hour = price_day.hour[i]
        solar_hour = solar_day.hour[i]

        if price_hour.valid:
            target.valid = True
            target.price = price_hour.price
            target.earning = price_hour.earning
            target.highest = price_hour.highest
            target.lowest = price_hour.lowest

        if solar_hour.valid:
            target.valid = True
            target.estimated_solar_power = solar_hour.estimated_solar_power
            target.estimated_solar_power_raw = solar_hour.estimated_solar_power_raw

        if not price_hour.valid and price_day.valid and target.valid:
            # An hour with a forecast but no price (a gap in the source):
            # not free -- priced like its nearest priced neighbours.
            neighbour = _nearest_priced(price_day, i)
            if neighbour is not None:
                target.price = neighbour.price
                target.earning = neighbour.earning

        mean = house_load.get(i) if house_load else None
        if mean is not None:
            target.estimated_house_load = max(round(mean.house_load), MIN_SIGMA_WH)
            target.estimated_house_load_sigma = mean.house_load_sigma
        else:
            target.estimated_house_load = MIN_SIGMA_WH

    day.valid = price_day.valid or solar_day.valid
    day.index_lowest = price_day.index_lowest
    day.index_highest = price_day.index_highest
    day.earning_on_return_all_day = price_day.earning_on_return_all_day
    return day


def _planning_tomorrow(today: Day, tomorrow: Day, price_tomorrow: Day) -> Day:
    """Tomorrow as the planner sees it.

    Before tomorrow's prices are out (early afternoon) its hours carry only
    solar and the calculated house load, at price 0 -- so what the battery
    still holds at midnight for the calculated use after it looked worth
    next to nothing, and nothing was charged for it. Until the real prices
    come, each such hour is priced like the same hour today. Returns a copy
    then (the estimated prices aren't shown as tomorrow's)."""
    if not today.valid or all(hour.valid for hour in price_tomorrow.hour):
        return tomorrow
    planned = copy.deepcopy(tomorrow)
    for hour, price_hour, ref in zip(planned.hour, price_tomorrow.hour, today.hour, strict=True):
        if price_hour.valid or not ref.valid:
            continue
        hour.valid = True
        hour.price = ref.price
        hour.earning = ref.earning
    planned.valid = True
    return planned


def _battery_efficiency(round_trip: float | None) -> float | None:
    """The one-way efficiency the planner uses for each of charging and
    discharging, from the measured round trip (None: not measured yet)."""
    if round_trip is None:
        return None
    LOGGER.debug("orchestrator: measured battery round trip %.3f", round_trip)
    return math.sqrt(round_trip)


def _solar_to_battery(sample: FiveMin) -> float:
    """Energy-balance estimate: how much of this sample's battery charging
    (if any) is attributable to solar surplus, vs. `_grid_to_battery`'s
    remainder attributed to the grid. Not a separately-metered value — the
    inverter doesn't report a per-source charge split; solar surplus (solar
    minus house load) is charged to solar first, matching what actually
    happened at that moment."""
    charge_power = max(0.0, -sample.battery_power)
    solar_total = sample.real_solar_power_roof + sample.real_extra_pv_power
    solar_surplus = max(0.0, solar_total - sample.real_house_load)
    return min(charge_power, solar_surplus)


def _grid_to_battery(sample: FiveMin) -> float:
    """See `_solar_to_battery` — the remainder of this sample's battery
    charging not covered by solar surplus."""
    charge_power = max(0.0, -sample.battery_power)
    return charge_power - _solar_to_battery(sample)


def _effective_use_fee(
    use_fee: float, tariff: str | None, network_use_fee_normal: float, network_use_fee_low: float
) -> float:
    """`use_fee` plus the day/night network Afname fee for `tariff` (DSMR's
    "normal"/"low" indicator) -- no network fee added when tariff is
    unknown (non-DSMR house-load source, or an orphan-recovered hour that
    predates Hour.real_tariff).
    """
    network_fee = (
        network_use_fee_normal
        if tariff == "normal"
        else network_use_fee_low
        if tariff == "low"
        else 0.0
    )
    return use_fee + network_fee


def _sample_hour(
    hour: Hour,
    pv_roof: float,
    extra_pv: float,
    total_active_power: float,
    battery_power: float,
    use_fee: float,
    return_fee: float,
    vat_percentage: float,
    return_vat_percentage: float | None = None,
    ev_power: float = 0.0,
    slot: int = MAX_FIVE_MINS - 1,
) -> int | None:
    """Port of CalculatePower: accumulate one 5-minute sample into hour.five_min[].

    `slot` is the clock's 5-minute slot (minute // 5). The sample goes in
    the next free place, but never past `slot`: after a restart within a
    slot already sampled (the count restored from the hour progress), it
    replaces that slot's sample instead of adding one, so restarts don't
    fill the hour's 12 places before the hour ends. Returns the index
    written, or None when the sample was ignored.

    `return_vat_percentage` overrides `vat_percentage` for the return-price
    side of `hour.real_result` only -- defaults to `vat_percentage` when
    omitted (apply VAT to both sides, prior behavior). `ev_power` is the EV
    charger's power (part of the house load), kept apart in real_ev_load.
    """
    real_house_load = pv_roof + extra_pv + total_active_power + battery_power
    if real_house_load < 0.0:
        LOGGER.debug(
            "orchestrator: ignoring 5-minute sample with negative house load (%.0f)",
            real_house_load,
        )
        return None

    count = hour.five_min_count
    if not (0 <= count <= MAX_FIVE_MINS):
        LOGGER.warning("orchestrator: five_min_count out of bounds (%d)", count)
        return None

    index = min(count, max(0, min(slot, MAX_FIVE_MINS - 1)))
    sample = hour.five_min[index]
    sample.real_solar_power_roof = pv_roof
    sample.real_extra_pv_power = extra_pv
    sample.total_active_power = total_active_power
    sample.real_house_load = real_house_load
    sample.battery_power = battery_power
    sample.solar_to_battery = _solar_to_battery(sample)
    sample.grid_to_battery = _grid_to_battery(sample)
    sample.ev_power = max(0.0, min(ev_power, real_house_load))

    count = max(count, index + 1)
    hour.five_min_count = count

    samples = hour.five_min[:count]
    hour.real_solar_power_roof = round(sum(s.real_solar_power_roof for s in samples) / count)
    hour.real_extra_pv_power = round(sum(s.real_extra_pv_power for s in samples) / count)
    hour.real_house_load = round(sum(s.real_house_load for s in samples) / count)
    hour.real_ev_load = round(sum(s.ev_power for s in samples) / count)
    hour.total_active_power = round(sum(s.total_active_power for s in samples) / count)
    hour.real_solar_to_battery = round(sum(s.solar_to_battery for s in samples) / count)
    hour.real_grid_to_battery = round(sum(s.grid_to_battery for s in samples) / count)

    active_power = hour.total_active_power
    if active_power > 0.0:
        hour.real_result = (
            -active_power * mk_use_price(hour.price, use_fee, vat_percentage) / 1000.0
        )
    else:
        effective_return_vat = (
            return_vat_percentage if return_vat_percentage is not None else vat_percentage
        )
        hour.real_result = (
            -active_power * mk_return_price(hour.price, return_fee, effective_return_vat) / 1000.0
        )
    return index


# SMA's Modbus profile represents "no measurement" for a signed 32-bit
# register as 0x80000000 (S32 NaN) rather than an actual unavailable state —
# e.g. an AC-power register reads this while the inverter is asleep at
# night, since its controller isn't actively sampling that channel then.
# HA's core `modbus` integration passes that raw value straight through as
# the entity's state, so it must be filtered here rather than relying on the
# "unknown"/"unavailable" state check below. Treated as 0 W (not None) —
# the inverter genuinely is producing nothing while asleep, matching the
# same "configured source reading 0 W at night" case a real reading would
# give; None stays reserved for "no source configured at all".
_SMA_S32_NAN = -2147483648


def _entity_power(hass: HomeAssistant, entity_id: str | None) -> float | None:
    """Read a configured power-sensor entity's state in Watts, or None.

    Normalizes kW-reporting sensors (e.g. DSMR's usage/delivery) to Watts —
    unlike HomeWizard's `active_power_w`, not every power sensor reports in
    Watts already.
    """
    if not entity_id:
        return None
    state = hass.states.get(entity_id)
    if state is None or state.state in ("unknown", "unavailable"):
        return None
    try:
        value = float(state.state)
    except ValueError:
        LOGGER.warning("orchestrator: entity %s has a non-numeric state %r", entity_id, state.state)
        return None
    if value == _SMA_S32_NAN:
        return 0.0
    if state.attributes.get("unit_of_measurement") == UnitOfPower.KILO_WATT:
        value *= 1000
    return value


def _number_entity_value(
    hass: HomeAssistant, entry: ConfigEntry, key: str, default: float
) -> float:
    """Read one of this integration's own live-adjustable `number` entities
    (number.py — an SOC bound, or the minimum daily profit threshold) — its
    current value, or `default`.

    Resolved via the entity registry by unique_id (`f"{entry.entry_id}_
    {key}"`, matching `AlphaEssLocalSchedulerNumber`'s own `_attr_unique_id`)
    rather than a stored entity_id, since these entities belong to this
    same config entry — no per-installation linking needed, unlike
    `_extra_pv_power`'s external-entity options.

    `default` covers every reason the live value isn't usable: the entity
    hasn't been created yet (e.g. this is the very first refresh before
    the number platform finishes setup), its state is unknown/unavailable,
    or a non-numeric state — the scheduler always needs *some* value here,
    so falling back silently (rather than failing the whole schedule run)
    is the right behavior, unlike `_entity_power`'s None-propagation.
    """
    state = _own_entity_state(hass, entry, "number", key)
    if state is None:
        return default
    try:
        return float(state)
    except ValueError:
        LOGGER.warning(
            "orchestrator: number %s has a non-numeric state %r, using default %s",
            key,
            state,
            default,
        )
        return default


def _switch_entity_value(hass: HomeAssistant, entry: ConfigEntry, key: str, default: bool) -> bool:
    """Read one of this integration's own live-adjustable `switch` entities
    (switch.py) — its current on/off state, or `default`.

    Same entity-registry-by-unique_id resolution as `_number_entity_value`,
    for the same reason (the entity belongs to this config entry, no
    per-installation linking needed).
    """
    state = _own_entity_state(hass, entry, "switch", key)
    if state is None:
        return default
    return state == "on"


def _own_entity_state(
    hass: HomeAssistant, entry: ConfigEntry, platform: str, key: str
) -> str | None:
    """The state of one of this entry's own number/switch entities, or None.

    While the entry (re)loads, the planner's first run comes before these
    platforms are set up: the entity is then unavailable or missing, and
    its value only exists in Home Assistant's restore-state store (what
    RestoreNumber/RestoreEntity restore it from a moment later). Read it
    from there, so a reload -- e.g. after changing an option -- doesn't
    plan with the defaults instead of the user's settings.
    """
    entity_id = er.async_get(hass).async_get_entity_id(platform, DOMAIN, f"{entry.entry_id}_{key}")
    if entity_id is None:
        return None
    state = hass.states.get(entity_id)
    if state is not None and state.state not in ("unknown", "unavailable"):
        return state.state
    stored = _stored_state(hass, entity_id)
    if stored is not None and stored.state.state not in ("unknown", "unavailable"):
        return stored.state.state
    return None


def _stored_state(hass: HomeAssistant, entity_id: str) -> restore_state.StoredState | None:
    """An entity's state in the restore-state store, or None.

    HA 2026.11 replaced the ``last_states`` dict with
    ``async_get_stored_state()``; support both.
    """
    data = restore_state.async_get(hass)
    getter = getattr(data, "async_get_stored_state", None)
    if getter is not None:
        return getter(entity_id)
    last_states = getattr(data, "last_states", None)
    return last_states.get(entity_id) if last_states is not None else None


def _effective_max_grid_load_wh(hass: HomeAssistant, entry: ConfigEntry) -> float:
    """The max-grid-load cap actually in effect, in Wh (== average kW over a
    1-hour DP step).

    Whichever is higher of the live "Max grid load" slider (number.py, kW)
    and an optional external "peak load this month" sensor
    (CONF_PEAK_LOAD_THIS_MONTH_ENTITY, e.g. a P1/DSMR-derived template
    sensor) — the slider is a floor, not a ceiling: under the Belgian
    capaciteitstarief (billed on the month's single highest 15-min grid-
    import peak), once house load alone has already pushed that peak above
    the slider this month, charging up to that already-paid-for level costs
    nothing extra. The month's peak is rounded *down* to whole kW (11.4 kW
    -> 11 kW), keeping some margin under it. Shared by the schedule
    coordinator (hourly planning) and the dispatch coordinator (the live
    ~20s power command), so both layers always agree on the same cap.
    """
    max_grid_load_wh = (
        _number_entity_value(hass, entry, "max_grid_load", DEFAULT_MAX_GRID_LOAD) * 1000
    )
    peak_load_this_month_w = _entity_power(
        hass, entry.options.get(CONF_PEAK_LOAD_THIS_MONTH_ENTITY)
    )
    if peak_load_this_month_w is not None:
        whole_kw_w = math.floor(peak_load_this_month_w / 1000) * 1000
        max_grid_load_wh = max(max_grid_load_wh, whole_kw_w)
    return max_grid_load_wh


def grid_meter_power(hass: HomeAssistant, meter: GridMeter | None) -> float | None:
    """The meter's net grid power (positive = import, negative = export):
    import minus export for a meter giving them apart, else the import
    sensor's own signed value. None when a sensor has no reading."""
    if meter is None:
        return None
    imported = _entity_power(hass, meter.import_entity)
    if imported is None:
        return None
    if meter.export_entity is None:
        return imported
    exported = _entity_power(hass, meter.export_entity)
    return None if exported is None else imported - exported


def _grid_meter_reading_time(hass: HomeAssistant, meter: GridMeter) -> datetime | None:
    """When the meter's power sensor(s) last reported (the oldest of them),
    or None if one is missing.

    Uses `last_reported` (bumped on every report, even an unchanged value)
    where available, else `last_updated` -- a meter that drops off the
    network often leaves its last value standing rather than going
    unavailable, so the caller checks this for staleness.
    """
    times = []
    for entity_id in meter.power_entities:
        state = hass.states.get(entity_id)
        if state is None:
            return None
        times.append(getattr(state, "last_reported", None) or state.last_updated)
    return min(times)


def grid_meter_tariff(hass: HomeAssistant, meter: GridMeter | None) -> str | None:
    """The meter's active tariff ("normal"/"low") for the day/night network
    fee, or None without a (readable) tariff sensor -- no network fee then."""
    if meter is None or meter.tariff_entity is None:
        return None
    state = hass.states.get(meter.tariff_entity)
    if state is None or state.state in ("unknown", "unavailable"):
        return None
    return tariff_from_state(state.state, hass.config.country)


# The inverter counts as down -- its data a frozen old copy -- only when it
# hasn't answered any poll for this long: a dropped poll now and then (two
# Modbus clients sharing the inverter, a busy proxy) is no outage.
INVERTER_DOWN_AFTER = timedelta(minutes=5)


def _inverter_down(modbus_coordinator: Any, now: datetime) -> bool:
    """Whether the inverter has given no answer for INVERTER_DOWN_AFTER."""
    last_success_at = getattr(modbus_coordinator, "last_success_at", None)
    if last_success_at is None:
        # Not polled successfully since setup (or a coordinator without the
        # timestamp): go by its last poll.
        return not getattr(modbus_coordinator, "last_update_success", True)
    return now - last_success_at > INVERTER_DOWN_AFTER


def _estimated_extra_pv(pv_roof: float, options: Mapping[str, Any]) -> float | None:
    """The extra PV installation's power estimated from the roof's: the same
    sun, scaled by the two installations' peak power. None without both."""
    roof_wp = options.get(CONF_PV_POWER, 0) or 0
    extra_wp = options.get(CONF_EXTRA_PV_POWER_CAPACITY, 0) or 0
    if roof_wp <= 0 or extra_wp <= 0:
        return None
    return max(0.0, pv_roof) * extra_wp / roof_wp


def read_extra_pv_power(hass: HomeAssistant, options: Mapping[str, Any]) -> float | None:
    """The extra source's power right now: its power sensors summed, None
    when none of them gives a reading (see extra_pv.py)."""
    readings = [
        power
        for entity_id in extra_pv_power_entities(hass, options)
        if (power := _entity_power(hass, entity_id)) is not None
    ]
    return sum(readings) if readings else None


@dataclass
class RealPowerData:
    """One 5-minute sampling cycle's result.

    `day` is the accumulating today-so-far Day (hourly averages — see
    `_sample_hour`); `extra_pv_power` is that cycle's raw instantaneous
    reading (not hour-averaged), `None` specifically when no extra-PV source
    is configured at all (vs. `0.0` when configured but currently producing
    nothing) — sensor.py uses that distinction to show "unavailable" rather
    than a misleading 0 W for an unconfigured second installation.
    `yesterday_savings` is `storage.retrieve_day_savings`'s per-hour result
    for the previous calendar day — re-fetched every cycle (a single cheap
    SELECT) rather than cached, since a completed day's figures never
    change under normal operation.
    """

    day: Day
    extra_pv_power: float | None
    yesterday_savings: list[dict[str, float]] = field(default_factory=list)


class AlphaEssLocalRealDataCoordinator(DataUpdateCoordinator[RealPowerData]):
    """Samples real PV/battery/grid/extra-PV/house-load power every 5 minutes.

    Reads PV/battery/grid power from `modbus_coordinator.data` (already
    polled at 30s — no redundant Modbus traffic) plus the configured
    extra-PV/house-load entities. Accumulates into the current hour's
    `five_min[]` (port of `CalculatePower`); on an hour boundary, persists
    the just-completed hour via `storage.store_hour_data` (executor job).
    """

    config_entry: ConfigEntry

    def __init__(
        self,
        hass: HomeAssistant,
        entry: ConfigEntry,
        modbus_coordinator: AlphaEssLocalDataUpdateCoordinator,
        prices_coordinator: AlphaEssLocalPricesCoordinator,
    ) -> None:
        """Initialize the coordinator."""
        super().__init__(
            hass,
            LOGGER,
            config_entry=entry,
            name=f"{DOMAIN}_real_data",
            update_interval=timedelta(minutes=5),
        )
        self._modbus_coordinator = modbus_coordinator
        self._prices_coordinator = prices_coordinator
        self._today: Day | None = None
        self._last_hour: int | None = None
        # The inverter's own cumulative "Total Energy from PV" register
        # (modbus_data["pv_total_energy"], PV1/PV2/PV3 strings only),
        # captured at the start of the current hour -- its delta at the
        # next hour boundary overrides real_solar_power_roof with the
        # device's own continuous internal accumulation instead of our
        # coarse periodic power-sampling average (confirmed to under-count
        # roof generation by roughly half on days with fluctuating solar).
        # In-memory only (not persisted); a restart mid-hour loses this
        # baseline and that one hour silently falls back to the
        # sample-averaged value -- see _async_update_data.
        self._pv_total_energy_at_hour_start: float | None = None
        # Same pattern as _pv_total_energy_at_hour_start, for the inverter's
        # own cumulative battery charge/discharge counters
        # (modbus_data["battery_total_energy_charge"/"_discharge"]) -- their
        # deltas at the next hour boundary become
        # real_battery_charge_energy/real_battery_discharge_energy, instead
        # of the sample-averaged battery_power, which both under-counts
        # charging and over-counts discharging (see protocol.py's
        # REG_BATTERY_TOTAL_ENERGY_CHARGE comment). Also in-memory only.
        self._battery_charge_energy_at_hour_start: float | None = None
        self._battery_discharge_energy_at_hour_start: float | None = None
        # True while the inverter doesn't answer (no samples taken meanwhile),
        # the extra PV is being estimated, or the EV charger gives no reading
        # -- each logged once when it starts and when it ends.
        self._modbus_down = False
        self._extra_pv_estimating = False
        self._ev_missing = False
        # Missing extra-PV/consumer readings right after a (re)start (their
        # integrations still loading) aren't logged as errors yet.
        self._started = dt_util.utcnow()

    async def _async_update_data(self) -> RealPowerData:
        """Sample current power values and roll the hour/day over as needed."""
        now = dt_util.now()
        previous_day = self._today
        previous_hour = self._last_hour
        db_path = get_db_path(self.hass, self.config_entry)
        options = self.config_entry.options
        use_fee = options.get(CONF_PROVIDER_USE_FEE, DEFAULT_PROVIDER_USE_FEE)
        return_fee = options.get(CONF_PROVIDER_RETURN_FEE, DEFAULT_PROVIDER_RETURN_FEE)
        vat_percentage = options.get(CONF_VAT_PERCENTAGE, DEFAULT_VAT_PERCENTAGE)
        return_vat_percentage = (
            vat_percentage
            if options.get(CONF_APPLY_VAT_ON_RETURN, DEFAULT_APPLY_VAT_ON_RETURN)
            else 0.0
        )
        network_use_fee_normal = options.get(CONF_NETWORK_USE_FEE_NORMAL, DEFAULT_NETWORK_USE_FEE)
        network_use_fee_low = options.get(CONF_NETWORK_USE_FEE_LOW, DEFAULT_NETWORK_USE_FEE)

        is_new_day = previous_day is None or (
            previous_day.year,
            previous_day.mon,
            previous_day.day,
        ) != (now.year, now.month, now.day)
        if is_new_day:
            self._today = Day(year=now.year, mon=now.month, day=now.day, valid=True)
            # Rehydrate any hours already persisted for today — without this,
            # a Home Assistant restart mid-day would wipe hours completed
            # before the restart from the running "today" totals (e.g.
            # house_load_today), even though they're already safely stored.
            # On a genuine midnight rollover this just finds nothing yet.
            stored_hours = await self.hass.async_add_executor_job(
                storage.retrieve_day_hours, db_path, now.year, now.month, now.day
            )
            for hour_index, (
                house_load,
                solar_power_roof,
                extra_pv,
                solar_to_battery,
                grid_to_battery,
            ) in stored_hours.items():
                rehydrated_hour = self._today.hour[hour_index]
                rehydrated_hour.valid = True
                rehydrated_hour.real_house_load = house_load
                rehydrated_hour.real_solar_power_roof = solar_power_roof
                rehydrated_hour.real_extra_pv_power = extra_pv
                rehydrated_hour.real_solar_to_battery = solar_to_battery
                rehydrated_hour.real_grid_to_battery = grid_to_battery

            # Recover *yesterday's* last hour (23) the same way, if a
            # restart landed exactly at the day boundary -- the loop below
            # only looks at *today's* earlier hours, so a hung hour_progress
            # row from the previous calendar date's hour 23 would otherwise
            # never get promoted into hour_data (it stops being "today" the
            # moment this block runs, so nothing else ever revisits it).
            yesterday_date = date(now.year, now.month, now.day) - timedelta(days=1)
            yesterday_stored_hours = await self.hass.async_add_executor_job(
                storage.retrieve_day_hours,
                db_path,
                yesterday_date.year,
                yesterday_date.month,
                yesterday_date.day,
            )
            if (MAX_HOURS - 1) not in yesterday_stored_hours:
                orphaned_yesterday = await self.hass.async_add_executor_job(
                    storage.retrieve_hour_progress,
                    db_path,
                    yesterday_date.year,
                    yesterday_date.month,
                    yesterday_date.day,
                    MAX_HOURS - 1,
                )
                if orphaned_yesterday is not None:
                    (
                        house_load,
                        solar_power_roof,
                        extra_pv,
                        active_power,
                        _sample_count,
                        solar_to_battery,
                        grid_to_battery,
                        _pv_total_energy_at_hour_start,
                        _battery_charge_energy_at_hour_start,
                        _battery_discharge_energy_at_hour_start,
                    ) = orphaned_yesterday
                    yesterday_day = Day(
                        year=yesterday_date.year,
                        mon=yesterday_date.month,
                        day=yesterday_date.day,
                        valid=True,
                    )
                    recovered_hour = yesterday_day.hour[MAX_HOURS - 1]
                    recovered_hour.valid = True
                    recovered_hour.real_house_load = house_load
                    recovered_hour.real_solar_power_roof = solar_power_roof
                    recovered_hour.real_extra_pv_power = extra_pv
                    recovered_hour.total_active_power = active_power
                    recovered_hour.real_solar_to_battery = solar_to_battery
                    recovered_hour.real_grid_to_battery = grid_to_battery
                    await self.hass.async_add_executor_job(
                        storage.store_hour_data,
                        db_path,
                        yesterday_day,
                        MAX_HOURS - 1,
                        use_fee,
                        return_fee,
                        vat_percentage,
                    )
                    await self.hass.async_add_executor_job(
                        storage.delete_hour_progress,
                        db_path,
                        yesterday_date.year,
                        yesterday_date.month,
                        yesterday_date.day,
                        MAX_HOURS - 1,
                    )

            # Recover any *earlier* hour that finished (a full-count
            # hour_progress row) but never made it into hour_data — this
            # happens if a restart landed exactly between that hour
            # completing and the next update cycle that would normally
            # have migrated it (the previous_hour-transition block further
            # down, which only runs while this same coordinator instance
            # keeps running). Only hours strictly before now.hour are
            # candidates; now.hour's own in-progress row is handled
            # separately just below, since it's still genuinely ongoing.
            for hour_index in range(now.hour):
                if hour_index in stored_hours:
                    continue
                orphaned_progress = await self.hass.async_add_executor_job(
                    storage.retrieve_hour_progress,
                    db_path,
                    now.year,
                    now.month,
                    now.day,
                    hour_index,
                )
                if orphaned_progress is None:
                    continue
                (
                    house_load,
                    solar_power_roof,
                    extra_pv,
                    active_power,
                    _sample_count,
                    solar_to_battery,
                    grid_to_battery,
                    _pv_total_energy_at_hour_start,
                    _battery_charge_energy_at_hour_start,
                    _battery_discharge_energy_at_hour_start,
                ) = orphaned_progress
                recovered_hour = self._today.hour[hour_index]
                recovered_hour.valid = True
                recovered_hour.real_house_load = house_load
                recovered_hour.real_solar_power_roof = solar_power_roof
                recovered_hour.real_extra_pv_power = extra_pv
                recovered_hour.total_active_power = active_power
                recovered_hour.real_solar_to_battery = solar_to_battery
                recovered_hour.real_grid_to_battery = grid_to_battery
                await self.hass.async_add_executor_job(
                    storage.store_hour_data,
                    db_path,
                    self._today,
                    hour_index,
                    use_fee,
                    return_fee,
                    vat_percentage,
                )
                await self.hass.async_add_executor_job(
                    storage.delete_hour_progress,
                    db_path,
                    now.year,
                    now.month,
                    now.day,
                    hour_index,
                )

            # Also rehydrate the *current*, still-in-progress hour's samples
            # so far — otherwise a restart mid-hour would silently drop
            # whatever 5-minute samples had already landed this hour. Since
            # only the running average + count survive (not the individual
            # samples), the synthetic samples below are all set to that same
            # average — mathematically equivalent for `_sample_hour`'s
            # averaging, since sum(count * average) / count == average.
            hour_progress = await self.hass.async_add_executor_job(
                storage.retrieve_hour_progress, db_path, now.year, now.month, now.day, now.hour
            )
            if hour_progress is not None:
                (
                    house_load,
                    solar_power_roof,
                    extra_pv,
                    active_power,
                    sample_count,
                    solar_to_battery,
                    grid_to_battery,
                    pv_total_energy_at_hour_start,
                    battery_charge_energy_at_hour_start,
                    battery_discharge_energy_at_hour_start,
                ) = hour_progress
                current_hour = self._today.hour[now.hour]
                current_hour.valid = True
                current_hour.five_min_count = sample_count
                current_hour.real_house_load = house_load
                current_hour.real_solar_power_roof = solar_power_roof
                current_hour.real_extra_pv_power = extra_pv
                current_hour.total_active_power = active_power
                current_hour.real_solar_to_battery = solar_to_battery
                current_hour.real_grid_to_battery = grid_to_battery
                if pv_total_energy_at_hour_start is not None:
                    self._pv_total_energy_at_hour_start = pv_total_energy_at_hour_start
                if battery_charge_energy_at_hour_start is not None:
                    self._battery_charge_energy_at_hour_start = battery_charge_energy_at_hour_start
                if battery_discharge_energy_at_hour_start is not None:
                    self._battery_discharge_energy_at_hour_start = (
                        battery_discharge_energy_at_hour_start
                    )
                for sample in current_hour.five_min[:sample_count]:
                    sample.real_house_load = house_load
                    sample.real_solar_power_roof = solar_power_roof
                    sample.real_extra_pv_power = extra_pv
                    sample.total_active_power = active_power
                    # From the energy balance (house = PV + grid + battery),
                    # so the synthetic samples aren't shown as 0 W battery.
                    sample.battery_power = house_load - solar_power_roof - extra_pv - active_power
                    sample.solar_to_battery = solar_to_battery
                    sample.grid_to_battery = grid_to_battery

            # Put back the real 5-minute samples stored so far today -- for
            # the panel's power curve (today_power), which otherwise starts
            # empty after a restart. Only the samples themselves are restored;
            # hour averages and counts above stay as they were (completed
            # hours get a sample count so the curve shows their samples).
            stored_samples = await self.hass.async_add_executor_job(
                storage.retrieve_day_five_min, db_path, now.year, now.month, now.day
            )
            for hour_index, slots in stored_samples.items():
                restored_hour = self._today.hour[hour_index]
                if not restored_hour.valid:
                    continue
                for slot, stored in slots.items():
                    if 0 <= slot < MAX_FIVE_MINS:
                        sample = restored_hour.five_min[slot]
                        sample.real_solar_power_roof = stored.real_solar_power_roof
                        sample.real_extra_pv_power = stored.real_extra_pv_power
                        sample.total_active_power = stored.total_active_power
                        sample.battery_power = stored.battery_power
                        sample.real_house_load = stored.real_house_load
                        sample.ev_power = stored.ev_power
                if hour_index != now.hour:
                    restored_hour.five_min_count = max(
                        restored_hour.five_min_count, min(MAX_FIVE_MINS, max(slots) + 1)
                    )

        hour = self._today.hour[now.hour]
        hour.valid = True
        # Kept in sync every cycle (not just once) so a same-hour price
        # correction (e.g. Frank Energie republishing) is picked up before
        # this hour is persisted via storage.store_hour_data once it
        # becomes "previous_hour" below -- that's what makes
        # storage.retrieve_day_savings' EUR figures meaningful; before this,
        # Hour.price silently stayed at its 0.0 dataclass default forever,
        # since nothing else in this coordinator ever set it.
        prices_today = (self._prices_coordinator.data or {}).get("today")
        if prices_today is not None and prices_today.valid and prices_today.hour[now.hour].valid:
            hour.price = prices_today.hour[now.hour].price

        modbus_data = self._modbus_coordinator.data or {}
        # The inverter hasn't answered for a while: its data is a frozen
        # copy of the last good one, so take no samples meanwhile.
        modbus_ok = not _inverter_down(self._modbus_coordinator, dt_util.utcnow()) and bool(
            modbus_data
        )
        if not modbus_ok and not self._modbus_down:
            LOGGER.error("orchestrator: inverter not answering -- no 5-minute samples meanwhile")
        elif modbus_ok and self._modbus_down:
            LOGGER.info("orchestrator: inverter answering again -- sampling resumed")
        self._modbus_down = not modbus_ok
        pv_roof = modbus_data.get("pv_power", 0)
        battery_power = modbus_data.get("battery_power", 0)
        pv_options = extra_pv_options(self.hass, self.config_entry)
        extra_pv_power = read_extra_pv_power(self.hass, pv_options)
        estimated = False
        if extra_pv_power is None and extra_pv_power_entities(self.hass, pv_options):
            # The extra installation's reading is gone (unreachable, or an
            # SMA asleep at night): it sees the same sun as the roof, so
            # scale the roof's production by the two installations' peaks.
            extra_pv_power = _estimated_extra_pv(pv_roof, pv_options)
            estimated = extra_pv_power is not None and extra_pv_power > 0
        starting = dt_util.utcnow() - self._started < STARTUP_GRACE
        # Logged only while the sun is up (an SMA asleep at night is normal).
        if estimated and starting:
            pass  # its integration may still be loading -- checked again later
        elif estimated and not self._extra_pv_estimating:
            LOGGER.error(
                "orchestrator: no extra PV reading -- estimating it from the roof's production"
            )
        elif extra_pv_power is not None and not estimated and self._extra_pv_estimating:
            LOGGER.info("orchestrator: extra PV reading back")
        if not (estimated and starting):
            self._extra_pv_estimating = estimated

        meter = configured_grid_meter(self.hass, self.config_entry.options)
        house_load_power = grid_meter_power(self.hass, meter)
        total_active_power = (
            house_load_power if house_load_power is not None else modbus_data.get("grid_power", 0)
        )

        tariff = grid_meter_tariff(self.hass, meter)
        if tariff is not None:
            hour.real_tariff = tariff

        # Consumption left out of the learned house load: the configured
        # consumers (EV chargers, a heat pump, ...), summed -- kept in
        # ev_power.
        readings = [
            _entity_power(self.hass, entity)
            for entity in excluded_power_entities(consumer_options(self.config_entry))
        ]
        ev_power = sum(reading for reading in readings if reading is not None)
        ev_missing = any(reading is None for reading in readings)
        if ev_missing:
            estimated = True  # its consumption would be counted as house load
        if ev_missing and starting:
            pass  # its integration may still be loading -- checked again later
        elif ev_missing and not self._ev_missing:
            LOGGER.error(
                "orchestrator: no reading from an excluded consumer (EV charger, ...) -- "
                "its hours are left out of the learning"
            )
        elif not ev_missing and self._ev_missing:
            LOGGER.info("orchestrator: excluded consumers' readings back")
        if not (ev_missing and starting):
            self._ev_missing = ev_missing

        sample_index = None
        if modbus_ok:
            sample_index = _sample_hour(
                hour,
                pv_roof,
                extra_pv_power or 0.0,
                total_active_power,
                battery_power,
                _effective_use_fee(
                    use_fee, hour.real_tariff, network_use_fee_normal, network_use_fee_low
                ),
                return_fee,
                vat_percentage,
                return_vat_percentage,
                ev_power=ev_power or 0.0,
                slot=now.minute // 5,
            )
            if estimated and sample_index is not None:
                hour.estimated = True

        pv_total_energy_kwh = modbus_data.get("pv_total_energy")
        battery_charge_energy_kwh = modbus_data.get("battery_total_energy_charge")
        battery_discharge_energy_kwh = modbus_data.get("battery_total_energy_discharge")
        hour_changed = previous_hour is not None and previous_hour != now.hour

        if previous_hour is not None and previous_hour != now.hour and previous_day is not None:
            # Override the just-completed hour's sample-averaged roof
            # generation with the inverter's own cumulative-register delta,
            # if available -- see _pv_total_energy_at_hour_start's comment.
            if pv_total_energy_kwh is not None and self._pv_total_energy_at_hour_start is not None:
                delta_wh = (pv_total_energy_kwh - self._pv_total_energy_at_hour_start) * 1000
                if delta_wh >= 0:  # guards a register reset/rollover, not just noise
                    previous_day.hour[previous_hour].real_solar_power_roof = round(delta_wh)

            # Same override for gross battery charge/discharge -- see
            # _battery_charge_energy_at_hour_start's comment.
            if (
                battery_charge_energy_kwh is not None
                and self._battery_charge_energy_at_hour_start is not None
            ):
                charge_delta_wh = (
                    battery_charge_energy_kwh - self._battery_charge_energy_at_hour_start
                ) * 1000
                if charge_delta_wh >= 0:
                    previous_day.hour[previous_hour].real_battery_charge_energy = round(
                        charge_delta_wh
                    )
            if (
                battery_discharge_energy_kwh is not None
                and self._battery_discharge_energy_at_hour_start is not None
            ):
                discharge_delta_wh = (
                    battery_discharge_energy_kwh - self._battery_discharge_energy_at_hour_start
                ) * 1000
                if discharge_delta_wh >= 0:
                    previous_day.hour[previous_hour].real_battery_discharge_energy = round(
                        discharge_delta_wh
                    )

            previous_hour_use_fee = _effective_use_fee(
                use_fee,
                previous_day.hour[previous_hour].real_tariff,
                network_use_fee_normal,
                network_use_fee_low,
            )
            await self.hass.async_add_executor_job(
                storage.store_hour_data,
                db_path,
                previous_day,
                previous_hour,
                previous_hour_use_fee,
                return_fee,
                vat_percentage,
            )
            await self.hass.async_add_executor_job(
                storage.delete_hour_progress,
                db_path,
                previous_day.year,
                previous_day.mon,
                previous_day.day,
                previous_hour,
            )

        if hour_changed or self._pv_total_energy_at_hour_start is None:
            self._pv_total_energy_at_hour_start = pv_total_energy_kwh
        if hour_changed or self._battery_charge_energy_at_hour_start is None:
            await self._store_battery_counter(db_path, now, modbus_data)
        if hour_changed or self._battery_charge_energy_at_hour_start is None:
            self._battery_charge_energy_at_hour_start = battery_charge_energy_kwh
        if hour_changed or self._battery_discharge_energy_at_hour_start is None:
            self._battery_discharge_energy_at_hour_start = battery_discharge_energy_kwh

        # Persisted after the baseline update above (not right after
        # _sample_hour) so a fresh hour's progress row is always tagged with
        # *that* hour's own baseline, never the just-completed hour's.
        # The sample just taken (if _sample_hour accepted it), for the
        # panel's power curve after a restart -- see storage.five_min_data.
        inverter_power = modbus_data.get("inverter_power")
        if sample_index is not None and modbus_ok and inverter_power is not None:
            await self.hass.async_add_executor_job(
                storage.store_inverter_sample,
                db_path,
                now,
                pv_roof,
                battery_power,
                inverter_power,
                5,
            )
        if sample_index is not None:
            await self.hass.async_add_executor_job(
                storage.store_five_min_sample,
                db_path,
                now.year,
                now.month,
                now.day,
                now.hour,
                sample_index,
                hour.five_min[sample_index],
            )

        if hour.five_min_count > 0:
            await self.hass.async_add_executor_job(
                storage.store_hour_progress,
                db_path,
                now.year,
                now.month,
                now.day,
                now.hour,
                hour.real_house_load,
                hour.real_solar_power_roof,
                hour.real_extra_pv_power,
                hour.total_active_power,
                hour.five_min_count,
                hour.real_solar_to_battery,
                hour.real_grid_to_battery,
                self._pv_total_energy_at_hour_start,
                self._battery_charge_energy_at_hour_start,
                self._battery_discharge_energy_at_hour_start,
            )

        self._last_hour = now.hour
        yesterday = now.date() - timedelta(days=1)
        yesterday_savings = await self.hass.async_add_executor_job(
            storage.retrieve_day_savings,
            db_path,
            yesterday.year,
            yesterday.month,
            yesterday.day,
            vat_percentage,
            return_vat_percentage,
        )
        return RealPowerData(
            day=self._today, extra_pv_power=extra_pv_power, yesterday_savings=yesterday_savings
        )

    async def _store_battery_counter(
        self, db_path: str, now: datetime, modbus_data: dict[str, Any]
    ) -> None:
        """The hour's starting SOC and battery counters, for the battery's
        measured round trip (see storage.learn_battery_round_trip)."""
        soc = modbus_data.get("battery_soc")
        charge_kwh = modbus_data.get("battery_total_energy_charge")
        discharge_kwh = modbus_data.get("battery_total_energy_discharge")
        if soc is None or charge_kwh is None or discharge_kwh is None:
            return
        await self.hass.async_add_executor_job(
            storage.store_battery_counter, db_path, now, soc, charge_kwh, discharge_kwh
        )


class AlphaEssLocalScheduleCoordinator(DataUpdateCoordinator[dict[str, Day]]):
    """Computes today's/tomorrow's battery schedule from the other coordinators' data.

    Not polled on a fixed interval — recomputing the DP scheduler every 30s
    would be wasteful. Refreshed on demand (`async_request_refresh`) by the
    hourly/daily `async_track_time_change` listeners set up in
    `__init__.py`, plus once at startup.
    """

    config_entry: ConfigEntry

    def __init__(
        self,
        hass: HomeAssistant,
        entry: ConfigEntry,
        modbus_coordinator: AlphaEssLocalDataUpdateCoordinator,
        prices_coordinator: AlphaEssLocalPricesCoordinator,
        solar_coordinator: SolarCoordinator,
    ) -> None:
        """Initialize the coordinator."""
        super().__init__(
            hass,
            LOGGER,
            config_entry=entry,
            name=f"{DOMAIN}_schedule",
            update_interval=None,
        )
        self._modbus_coordinator = modbus_coordinator
        self._prices_coordinator = prices_coordinator
        self._solar_coordinator = solar_coordinator
        # The battery's measured round trip as of the last planning run (the
        # planner uses it once known; the panel shows it).
        self.battery_round_trip = storage.BatteryRoundTrip()
        self.inverter_efficiency = storage.InverterEfficiency()

    async def _async_update_data(self) -> dict[str, Day]:
        """Merge price/solar/house-load sources and (re)run the scheduler."""
        db_path = get_db_path(self.hass, self.config_entry)
        options = self.config_entry.options
        now = dt_util.now()
        today_date = now.date()
        tomorrow_date = today_date + timedelta(days=1)

        mean_today = await self.hass.async_add_executor_job(
            storage.retrieve_mean_data, db_path, today_date.month, storage.c_weekday(today_date)
        )
        mean_tomorrow = await self.hass.async_add_executor_job(
            storage.retrieve_mean_data,
            db_path,
            tomorrow_date.month,
            storage.c_weekday(tomorrow_date),
        )

        today = merge_day_sources(
            today_date,
            self._prices_coordinator.data["today"],
            self._solar_coordinator.data["today"],
            mean_today,
        )
        tomorrow = merge_day_sources(
            tomorrow_date,
            self._prices_coordinator.data["tomorrow"],
            self._solar_coordinator.data["tomorrow"],
            mean_tomorrow,
        )

        # Restore today's once-per-day grid-charge/discharge budget (Phase
        # 7b) across restarts, so a Home Assistant reload doesn't forget it
        # already grid-charged/discharged today and risk doing so again.
        # Off by default's opposite — this option defaults ON; disabling it
        # reproduces the original's plain in-memory-only behavior.
        if options.get(CONF_PERSIST_DAILY_CHARGE_LIMIT, DEFAULT_PERSIST_DAILY_CHARGE_LIMIT):
            persisted = await self.hass.async_add_executor_job(
                storage.retrieve_dispatch_daily_state,
                db_path,
                today_date.year,
                today_date.month,
                today_date.day,
            )
            if persisted is not None:
                charge_on_grid_used, discharge_used, index_charge, index_discharge = persisted
                today.charge_on_grid_used = charge_on_grid_used
                today.discharge_used = discharge_used
                today.index_charge = index_charge
                today.index_discharge = index_discharge

        stored_actions = await self.hass.async_add_executor_job(
            storage.retrieve_day_actions,
            db_path,
            today_date.year,
            today_date.month,
            today_date.day,
        )
        once_per_day = options.get(
            CONF_PERSIST_DAILY_CHARGE_LIMIT, DEFAULT_PERSIST_DAILY_CHARGE_LIMIT
        )
        # The grid charge has no spent flag any more: once per day it is
        # bounded by what went into the battery today (one battery a day,
        # solar included); several a day it isn't bounded at all.
        today.charge_on_grid_used = False
        # What went into the battery today: the once-per-day budget's
        # count, and shown in the decision log either way.
        today.charged_today_wh = await self.hass.async_add_executor_job(
            storage.retrieve_day_battery_charge_wh,
            db_path,
            today_date.year,
            today_date.month,
            today_date.day,
            now.hour,
            (self._modbus_coordinator.data or {}).get("battery_total_energy_charge"),
        )
        today.discharged_today_wh = await self.hass.async_add_executor_job(
            storage.retrieve_day_battery_discharge_wh,
            db_path,
            today_date.year,
            today_date.month,
            today_date.day,
            now.hour,
            (self._modbus_coordinator.data or {}).get("battery_total_energy_discharge"),
        )
        if not once_per_day:
            today.discharge_used = False  # no grid discharge at all
        # Before the planner, so its own bookkeeping (index_charge, the
        # once-per-day result comparison) sees what the past hours did.
        _keep_past_hours(today, (self.data or {}).get("today"), now.hour, stored_actions)
        await self.hass.async_add_executor_job(
            storage.store_forecasts, db_path, _forecast_rows(today, tomorrow, now.hour)
        )
        self.battery_round_trip = await self.hass.async_add_executor_job(
            storage.learn_battery_round_trip,
            db_path,
            options.get(CONF_USABLE_BATTERY_CAPACITY, 0),
            today_date,
        )
        self.inverter_efficiency = await self.hass.async_add_executor_job(
            storage.learn_inverter_efficiency, db_path, today_date
        )

        max_grid_load_wh = _effective_max_grid_load_wh(self.hass, self.config_entry)

        vat_percentage = options.get(CONF_VAT_PERCENTAGE, DEFAULT_VAT_PERCENTAGE)
        config = ScheduleConfig(
            inverter_nominal_power=options.get(CONF_INVERTER_NOMINAL_POWER, 0),
            usable_battery_capacity=options.get(CONF_USABLE_BATTERY_CAPACITY, 0),
            use_fee=options.get(CONF_PROVIDER_USE_FEE, DEFAULT_PROVIDER_USE_FEE),
            return_fee=options.get(CONF_PROVIDER_RETURN_FEE, DEFAULT_PROVIDER_RETURN_FEE),
            vat_percentage=vat_percentage,
            return_vat_percentage=(
                vat_percentage
                if options.get(CONF_APPLY_VAT_ON_RETURN, DEFAULT_APPLY_VAT_ON_RETURN)
                else 0.0
            ),
            # Read live from this integration's own `number` entities
            # (number.py — sliders on the device itself, e.g. the
            # "Bediening"/Controls section) rather than a stored option
            # value, so the user can adjust these without a reload.
            # schedule.py's internal math uses data.py's 0.1%-unit scale
            # (e.g. 900=90.0%) for the SOC bounds, hence the *10; EUR for
            # daily_min_profit, hence the /100 (its own entity is in whole
            # cents — see number.py).
            max_soc_positive_price=round(
                _number_entity_value(
                    self.hass,
                    self.config_entry,
                    "max_soc_positive_price",
                    DEFAULT_MAX_SOC_POSITIVE_PRICE,
                )
                * 10
            ),
            max_soc_negative_price=round(
                _number_entity_value(
                    self.hass,
                    self.config_entry,
                    "max_soc_negative_price",
                    DEFAULT_MAX_SOC_NEGATIVE_PRICE,
                )
                * 10
            ),
            min_soc_discharge=round(
                _number_entity_value(
                    self.hass,
                    self.config_entry,
                    "min_soc_discharge",
                    DEFAULT_MIN_SOC_DISCHARGE,
                )
                * 10
            ),
            daily_min_profit=_number_entity_value(
                self.hass,
                self.config_entry,
                "daily_min_profit",
                round(DEFAULT_DAILY_MIN_PROFIT * 100),
            )
            / 100,
            discharge_enabled=_switch_entity_value(
                self.hass, self.config_entry, "discharge_enabled", True
            ),
            max_grid_load=max_grid_load_wh,
            multiple_per_day=not once_per_day,
            solar_spread=await self.hass.async_add_executor_job(
                storage.retrieve_forecast_spread, db_path
            )
            or None,
            fixed_hours=fixed_hours(options, today_date),
            battery_efficiency=_battery_efficiency(self.battery_round_trip.round_trip),
            inverter_charge_efficiency=self.inverter_efficiency.charge,
            inverter_discharge_efficiency=self.inverter_efficiency.discharge,
            inverter_charge_bands=tuple(b.charge for b in self.inverter_efficiency.bands),
            inverter_discharge_bands=tuple(b.discharge for b in self.inverter_efficiency.bands),
        )

        modbus_data = self._modbus_coordinator.data or {}
        last_plan_today = (self.data or {}).get("today")
        if (
            _inverter_down(self._modbus_coordinator, dt_util.utcnow())
            and last_plan_today is not None
            and (last_plan_today.year, last_plan_today.mon, last_plan_today.day)
            == (today_date.year, today_date.month, today_date.day)
        ):
            # The inverter hasn't answered for minutes: its SOC is a frozen
            # old value and nothing can be sent to it anyway -- keep today's
            # last plan.
            LOGGER.error("orchestrator: inverter not answering -- keeping the last plan")
            return self.data
        cur_soc = round(modbus_data.get("battery_soc", 0) * SOC_MAX_BATTERY / 100)

        planning_tomorrow = _planning_tomorrow(
            today, tomorrow, self._prices_coordinator.data["tomorrow"]
        )
        await self.hass.async_add_executor_job(
            run_scheduler, cur_soc, now.hour, today, planning_tomorrow, config
        )
        if today.valid:
            cur = today.hour[now.hour]
            solar_room, solar_after = solar_reservation(today, now.hour, config)
            empty_after = battery_empty_after(cur_soc, now.hour, today, planning_tomorrow, config)
            await self.hass.async_add_executor_job(
                partial(
                    storage.store_hour_action,
                    db_path,
                    today_date.year,
                    today_date.month,
                    today_date.day,
                    now.hour,
                    int(cur.charge),
                    selection=today.selection,
                    opt_extra=today.opt_extra,
                    min_profit=(
                        today.min_profit
                        if today.min_profit is not None
                        else config.daily_min_profit
                    ),
                    multiple_per_day=config.multiple_per_day,
                    charged_today=today.charged_today_wh,
                    discharged_today=today.discharged_today_wh,
                    day_budget=None if config.multiple_per_day else config.usable_battery_capacity,
                    tomorrow_estimated=planning_tomorrow is not tomorrow,
                    solar_room=solar_room,
                    solar_after=solar_after,
                    feed_in_allowed=config.discharge_enabled,
                    empty_after=empty_after,
                    price=cur.price if cur.valid else None,
                    cutoff_soc=cur.cutoff_soc,
                )
            )

        today.planned_at = now
        # Priced like yesterday, until today's prices come in (after a start,
        # within seconds as a rule).
        prices_today = self._prices_coordinator.data["today"]
        today.provisional = prices_today.valid and prices_today.source == PRICE_SOURCE_YESTERDAY
        return {"today": today, "tomorrow": tomorrow}


def _forecast_rows(today: Day, tomorrow: Day, cur_hour: int) -> list[storage.ForecastRow]:
    """This planning run's forecast for every coming hour (this one on),
    with how many hours ahead it is -- see storage.store_forecasts."""
    rows = []
    for offset, the_day in ((0, today), (MAX_HOURS, tomorrow)):
        if not the_day.valid:
            continue
        for h, hour in enumerate(the_day.hour):
            lead = offset + h - cur_hour
            if lead < 0 or not hour.valid:
                continue
            rows.append(
                storage.ForecastRow(
                    year=the_day.year,
                    mon=the_day.mon,
                    day=the_day.day,
                    hour=h,
                    lead=lead,
                    solar_raw=hour.estimated_solar_power_raw,
                    solar=hour.estimated_solar_power,
                    house_load=hour.estimated_house_load,
                )
            )
    return rows


def _keep_past_hours(
    today: Day, previous: Day | None, cur_hour: int, stored_actions: dict[int, int]
) -> None:
    """Keep what the hours before `cur_hour` actually did.

    `today` is rebuilt from prices/solar on every run, so without this the
    plan would show the past hours as whatever the new schedule fills in --
    e.g. a grid-charge hour turning into "charge from PV" an hour later.
    The action each hour ran with comes from storage (recorded every run,
    so it survives a restart); the previous run's plan (same day) adds its
    cutoff SOC and feed-in. Before storage had an hour, the once-per-day
    grid-charge/discharge hours (index_charge/index_discharge) still mark it.
    """
    same_day = previous is not None and (previous.year, previous.mon, previous.day) == (
        today.year,
        today.mon,
        today.day,
    )
    for h in range(min(cur_hour, len(today.hour))):
        past = today.hour[h]
        if same_day:
            kept = previous.hour[h]
            past.charge = kept.charge
            past.cutoff_soc = kept.cutoff_soc
            past.feed_in = kept.feed_in
        if h in stored_actions:
            past.charge = Charge(stored_actions[h])
        elif not same_day and today.charge_on_grid_used and h == today.index_charge:
            past.charge = Charge.CHARGING_ON_GRID
        elif not same_day and today.discharge_used and h == today.index_discharge:
            past.charge = Charge.CHARGING_DISCHARGE


# Dispatch cycle; halved while charging from the grid, so the grid-charge
# regulation (see _regulate_grid_charge) catches a new load quickly.
DISPATCH_INTERVAL = timedelta(seconds=20)
DISPATCH_INTERVAL_GRID_CHARGE = timedelta(seconds=10)
# How long after a write a grid reading is trusted to reflect it: the P1
# meter updates about every second; the inverter's own grid reading only
# with the 30 s Modbus poll.
GRID_SETTLE_P1_S = 5
GRID_SETTLE_MODBUS_S = 35
# A P1 reading older than this counts as missing (meter offline): grid
# charging is then regulated on the inverter's own grid reading; DSMR/
# HomeWizard normally report every 1-10 s.
GRID_READING_MAX_AGE_S = 60


def fresh_p1_power(
    hass: HomeAssistant, meter: GridMeter, now: datetime
) -> tuple[float | None, datetime | None]:
    """The smart meter's net grid power (W) and when it was measured --
    power None when it has no reading or one older than
    GRID_READING_MAX_AGE_S (meter offline)."""
    measured_at = _grid_meter_reading_time(hass, meter)
    if measured_at is None or (now - measured_at).total_seconds() > GRID_READING_MAX_AGE_S:
        return None, measured_at
    return grid_meter_power(hass, meter), measured_at


def grid_meter_status(hass: HomeAssistant, entry: ConfigEntry, now: datetime) -> dict[str, Any]:
    """Which grid meter and which grid-charge cap are in use, for the panel.

    `meters`: the P1/smart-meter source (when configured), then the
    inverter's own grid reading -- the one in use marked active (the P1
    meter while it gives fresh readings). It measures the house load, the
    day/night tariff and the grid import the grid charge is regulated on.
    `caps`: the "max grid load" slider and the month's peak (when a sensor
    is configured) -- the higher one, in whole kW, is the cap in force
    (see _effective_max_grid_load_wh).
    """
    options = entry.options
    meters: list[dict[str, Any]] = []
    meter = configured_grid_meter(hass, options)
    p1_ok = False
    if meter is not None:
        state = hass.states.get(meter.import_entity)
        name = f"P1-meter ({state.name if state else meter.import_entity})"
        p1_ok = fresh_p1_power(hass, meter, now)[0] is not None
        meters.append({"name": name, "active": p1_ok, "error": not p1_ok})
    runtime = getattr(entry, "runtime_data", None)
    modbus_data = (runtime.modbus_coordinator.data if runtime else None) or {}
    inverter_ok = modbus_data.get("grid_power") is not None
    meters.append(
        {"name": "Omvormer (eigen netmeting)", "active": not p1_ok, "error": not inverter_ok}
    )

    slider_w = _number_entity_value(hass, entry, "max_grid_load", DEFAULT_MAX_GRID_LOAD) * 1000
    peak_entity = options.get(CONF_PEAK_LOAD_THIS_MONTH_ENTITY)
    peak_w = _entity_power(hass, peak_entity)
    peak_floor_w = math.floor(peak_w / 1000) * 1000 if peak_w is not None else None
    peak_in_force = peak_floor_w is not None and peak_floor_w > slider_w
    caps = [
        {
            "name": f"Schuifregelaar {slider_w / 1000:g} kW",
            "active": not peak_in_force,
            "error": False,
        }
    ]
    if peak_entity:
        caps.append(
            {
                "name": "Maandpiek "
                + ("niet beschikbaar" if peak_w is None else f"{peak_floor_w / 1000:g} kW"),
                "active": peak_in_force,
                "error": peak_w is None,
            }
        )
    return {"meters": meters, "caps": caps}


class AlphaEssLocalDispatchCoordinator(DataUpdateCoordinator[dispatch.DispatchDecision | None]):
    """Decides (and, if `control_enabled`, writes) the inverter's dispatch
    mode roughly every 20 seconds — port of `CheckAndSetChargingMode` plus
    `DoMinuteWork`'s once-per-day charge/discharge bookkeeping.

    Reading the inverter's current dispatch state (`async_get_dispatch_param`/
    `async_get_max_feed_into_grid`) always happens, regardless of
    `control_enabled` — that's what makes "log what it would do" possible
    without ever writing. The only two calls that touch the real inverter
    (`async_set_dispatch_param`/`async_set_max_feed_into_grid`) are gated
    behind that option, which defaults to off.

    Also (optionally) curtails a second, separately-metered "extra PV"
    installation via `modbus.write_register` during negative-price hours —
    see `dispatch.decide_extra_pv_state`. No-op unless both a Modbus hub is
    configured and its own feature toggle is on; the actual write is then
    still gated by `control_enabled`, same as the battery dispatch.
    """

    config_entry: ConfigEntry

    def __init__(
        self,
        hass: HomeAssistant,
        entry: ConfigEntry,
        modbus_coordinator: AlphaEssLocalDataUpdateCoordinator,
        schedule_coordinator: AlphaEssLocalScheduleCoordinator,
    ) -> None:
        """Initialize the coordinator."""
        super().__init__(
            hass,
            LOGGER,
            config_entry=entry,
            name=f"{DOMAIN}_dispatch",
            update_interval=DISPATCH_INTERVAL,
        )
        self._modbus_coordinator = modbus_coordinator
        self._schedule_coordinator = schedule_coordinator
        self._last_hour: int | None = None
        self._last_read_dispatch_param: DispatchParam | None = None
        self._last_set_dispatch_param: DispatchParam | None = None
        self._provider_charging_power = 0
        self._manual_override: tuple[Charge, int | None] | None = None
        self._last_extra_pv_state: dispatch.ExtraPvState | None = None
        self._last_charge_on_grid_used = False
        self._last_discharge_used = False
        self._last_spent_hours: tuple[int | None, int | None] = (None, None)
        # This hour's dispatch as last stored for the decision log.
        self._dispatch_record: dict | None = None
        # Grid-charge regulation state: the charge power currently being
        # regulated (None when not charging from the grid) and when it was
        # last written, so a correction only uses a grid reading taken after
        # the inverter had time to react to the previous write.
        self._grid_charge_power: int | None = None
        self._grid_charge_written_at: datetime | None = None
        # True while the configured P1 meter gives no fresh reading and the
        # inverter's own grid reading is used instead (logged on change).
        self._p1_fallback = False
        # True while writing the extra PV's on/off register keeps failing.
        self._extra_pv_unreachable = False
        # Since when the plan isn't the one for now (see _plan_pending).
        self._started_at = dt_util.now()
        self._plan_wait_since: datetime | None = None
        self._plan_too_old_logged = False

    def _plan_pending(self, day: Day | None, now: datetime) -> bool:
        """Whether to leave the inverter as it is a moment longer: the plan
        is from an earlier hour (the hourly replanning is still running), or
        priced like yesterday right after a start (today's prices come in
        within seconds). Acting on it meanwhile set a target from the old
        plan, or a different action, for a few seconds. At most PLAN_WAIT;
        then that plan is followed after all."""
        pending = False
        if day is not None and day.planned_at is not None:
            planned = (day.planned_at.date(), day.planned_at.hour)
            stale = planned != (now.date(), now.hour)
            early = now - self._started_at < PLAN_WAIT
            pending = stale or (day.provisional and early)
        if not pending:
            self._plan_wait_since = None
            return False
        if self._plan_wait_since is None:
            self._plan_wait_since = now
            LOGGER.debug("dispatch: waiting for the plan for %02d:00", now.hour)
        if now - self._plan_wait_since < PLAN_WAIT:
            return True
        if now - self._plan_wait_since < PLAN_WAIT + DISPATCH_INTERVAL:
            LOGGER.warning(
                "dispatch: no new plan for %02d:00 after %d s -- following the last one",
                now.hour,
                PLAN_WAIT.total_seconds(),
            )
        return False

    def _plan_too_old(self, day: Day | None, now: datetime) -> bool:
        """Whether the plan is from another day or older than PLAN_MAX_AGE
        (the planning keeps failing): following it would repeat, say,
        yesterday's grid charge at today's prices. Logged once until a
        fresh plan comes."""
        too_old = (
            day is not None
            and day.planned_at is not None
            and (day.planned_at.date() != now.date() or now - day.planned_at > PLAN_MAX_AGE)
        )
        if too_old and not self._plan_too_old_logged:
            LOGGER.warning(
                "dispatch: the plan is from %s -- too old to follow, using the safe default",
                day.planned_at.strftime("%Y-%m-%d %H:%M"),
            )
        elif not too_old and self._plan_too_old_logged:
            LOGGER.info("dispatch: following the plan again")
        self._plan_too_old_logged = too_old
        return too_old

    def _measured_grid_power(self, now: datetime) -> tuple[float | None, datetime | None]:
        """Measured net grid power (W, + = import) and when it was measured.

        The P1/smart-meter source when one is configured and gives a fresh
        reading (at most GRID_READING_MAX_AGE_S old). Otherwise -- no P1
        source, or the meter is offline -- the inverter's own grid reading:
        the same net import at the grid connection, only polled every 30 s,
        so its exact time isn't known (None). With the meter offline its
        month-peak sensor is gone too, so the cap falls back to the slider
        (see _effective_max_grid_load_wh).
        """
        meter = configured_grid_meter(self.hass, self.config_entry.options)
        if meter is not None:
            power, measured_at = fresh_p1_power(self.hass, meter, now)
            if power is not None:
                if self._p1_fallback:
                    LOGGER.info("dispatch: P1 meter reading back -- regulating on it again")
                    self._p1_fallback = False
                return power, measured_at
            if not self._p1_fallback:
                LOGGER.error(
                    "dispatch: no valid P1 meter reading -- regulating grid charge on the "
                    "inverter's own grid reading until it returns"
                )
                self._p1_fallback = True
        return (self._modbus_coordinator.data or {}).get("grid_power"), None

    def _reading_after_last_write(self, measured_at: datetime | None, now: datetime) -> bool:
        """Whether a reading can already reflect the last write.

        A P1 reading must be taken at least GRID_SETTLE_P1_S after it (the
        inverter needs a moment to change its charge power); a Modbus
        reading has no timestamp, so wait for a full poll after the write.
        """
        written_at = self._grid_charge_written_at
        if written_at is None:
            return True
        if measured_at is not None:
            return (measured_at - written_at).total_seconds() >= GRID_SETTLE_P1_S
        return (now - written_at).total_seconds() >= GRID_SETTLE_MODBUS_S

    def _regulate_grid_charge(
        self,
        decision: dispatch.DispatchDecision,
        hour: Hour,
        config: dispatch.DispatchConfig,
        control_enabled: bool,
        hour_start: bool,
        now: datetime,
    ) -> dispatch.DispatchDecision:
        """Correct a grid-charge decision's power from the measured grid import.

        Only while actually charging from the grid with control enabled (in
        log-only mode nothing is written, so there'd be no feedback to
        regulate on). The first cycle of a session -- and of every hour --
        starts from the estimate-based power decide_dispatch already chose.
        Polls twice as often during a session, so a new load is caught fast.
        """
        if not control_enabled or not dispatch.is_grid_charge(decision.param, hour):
            self._grid_charge_power = None
            self.update_interval = DISPATCH_INTERVAL
            return decision

        self.update_interval = DISPATCH_INTERVAL_GRID_CHARGE
        grid_w, measured_at = self._measured_grid_power(now)
        if grid_w is None:
            # Neither the P1 meter nor the inverter gives a grid reading:
            # the cap can't be guarded, so don't charge from the grid.
            if self._grid_charge_power != 0:
                LOGGER.error(
                    "dispatch: no grid reading at all -- stopping grid charge until one returns"
                )
            self._grid_charge_power = 0
            return replace(decision, param=replace(decision.param, power=0))

        if self._grid_charge_power is None or hour_start:
            self._grid_charge_power = decision.param.power
            return decision

        if self._reading_after_last_write(measured_at, now):
            current = self._grid_charge_power
            battery_w = (self._modbus_coordinator.data or {}).get("battery_power")
            actual_charge_w = None if battery_w is None else max(0.0, -battery_w)
            new = dispatch.regulate_grid_charge_power(current, grid_w, config, actual_charge_w)
            over_cap = grid_w > config.max_grid_load
            if abs(new - current) >= dispatch.GRID_CHARGE_DEADBAND_W or (
                over_cap and new < current
            ):
                LOGGER.info(
                    "dispatch: grid import %.0f W vs cap %.0f W -> charge power %d -> %d W",
                    grid_w,
                    config.max_grid_load,
                    current,
                    new,
                )
                self._grid_charge_power = new

        return replace(decision, param=replace(decision.param, power=self._grid_charge_power))

    async def _record_dispatch(
        self,
        db_path: str,
        now: datetime,
        decision: dispatch.DispatchDecision,
        control_enabled: bool,
    ) -> None:
        """Keep this hour's dispatch for the decision log: the mode(s) in
        order, the first power and the largest one. Stored only when that
        changes, not every cycle.

        Only State of Charge control's power counts: it is what the battery
        is charged from (or discharged into) the grid at. The other modes
        carry a placeholder (`_full_dispatch_power`: let the inverter
        decide), which would make an hour look like it charged far harder
        than it did."""
        key = (now.date(), now.hour)
        mode = dispatch.set_dispatch_msg(decision.param.mode)
        power = (
            decision.param.power
            if decision.param.mode == DispatchMode.STATE_OF_CHARGE_CONTROL
            else None
        )
        record = self._dispatch_record
        if record is None or record["key"] != key:
            record = {"key": key, "modes": [mode], "power": power, "power_max": power}
        else:
            record = dict(record, modes=list(record["modes"]))
            if record["modes"][-1] != mode:
                record["modes"].append(mode)
            if record["power"] is None:
                record["power"] = record["power_max"] = power
            elif power is not None and abs(power) > abs(record["power_max"]):
                record["power_max"] = power
        record["written"] = control_enabled
        record["manual"] = self._manual_override is not None
        if record == self._dispatch_record:
            return
        self._dispatch_record = record
        await self.hass.async_add_executor_job(
            partial(
                storage.store_hour_dispatch,
                db_path,
                now.year,
                now.month,
                now.day,
                now.hour,
                mode=" → ".join(record["modes"]),
                power=record["power"],
                power_max=record["power_max"],
                written=record["written"],
                manual=record["manual"],
            )
        )

    def set_manual_override(self, charge: Charge | None, cutoff_soc: int | None = None) -> None:
        """Force the next decision to use `charge` (and optionally its
        cutoff SOC) instead of the schedule's own choice for the current
        hour, until cleared with `charge=None`. Backing implementation for
        the manual-override services — port of `ReadConfigMinute`'s
        `C`/`D`/`P`/`N` commands, kept active (not one-shot) until
        explicitly cleared, matching the original's "config file still says
        the command" persistence but through a usable HA service."""
        self._manual_override = None if charge is None else (charge, cutoff_soc)

    @property
    def extra_pv_unreachable(self) -> bool:
        """True while writing the extra PV's on/off register keeps failing."""
        return self._extra_pv_unreachable

    @property
    def manual_override(self) -> Charge | None:
        """The currently forced charge action, or None when following the schedule."""
        return None if self._manual_override is None else self._manual_override[0]

    async def _async_update_data(self) -> dispatch.DispatchDecision | None:
        """Decide this cycle's dispatch mode and (maybe) write it."""
        now = dt_util.now()
        hour_start = self._last_hour != now.hour

        schedule_data = self._schedule_coordinator.data
        schedule_day = schedule_data["today"] if schedule_data else None
        if self._plan_pending(schedule_day, now):
            # Not even the hour's bookkeeping: its first cycle comes once
            # the plan for it is there.
            return self.data

        plan_too_old = self._plan_too_old(schedule_day, now)
        if plan_too_old:
            hour = dispatch.SAFE_DEFAULT_HOUR
        elif schedule_day is not None and schedule_day.valid and schedule_day.hour[now.hour].valid:
            hour = schedule_day.hour[now.hour]
            if hour_start:
                for override in hour.provider_override:
                    override.valid = False
        else:
            if hour_start:
                LOGGER.warning(
                    "dispatch: no valid schedule for %02d:00 yet, using safe default", now.hour
                )
            hour = dispatch.SAFE_DEFAULT_HOUR

        options = self.config_entry.options
        db_path = get_db_path(self.hass, self.config_entry)
        persist_daily_limit = options.get(
            CONF_PERSIST_DAILY_CHARGE_LIMIT, DEFAULT_PERSIST_DAILY_CHARGE_LIMIT
        )
        control_enabled = options.get(CONF_CONTROL_ENABLED, DEFAULT_CONTROL_ENABLED)
        modbus_data = self._modbus_coordinator.data or {}
        cur_soc = round(modbus_data.get("battery_soc", 0) * SOC_MAX_BATTERY / 100)

        # Extra-PV price-based on/off control (optional — a Modbus write to
        # a *different* device, e.g. a second SMA inverter, via HA's core
        # `modbus` integration; not the same connection api.py uses for the
        # AlphaESS inverter itself). Deliberately decoupled from the
        # battery-dispatch logic below: it only depends on this hour's
        # earning/cutoff and the current SOC (all already available here),
        # so it runs unconditionally every cycle rather than being subject
        # to that logic's early returns (already-set, provider-override).
        # Needs both a configured hub AND its own
        # dedicated feature toggle (CONF_EXTRA_PV_CONTROL_ENABLED, separate
        # from the battery's CONF_CONTROL_ENABLED) — that toggle lets the
        # hub/register config be entered once and paused/resumed without
        # clearing it. Even when both are on, an actual write still only
        # happens when CONF_CONTROL_ENABLED is also on (logged either way).
        extra_pv_switch_entities = extra_pv_switches(extra_pv_options(self.hass, self.config_entry))
        extra_pv_hub = options.get(CONF_EXTRA_PV_MODBUS_HUB)
        extra_pv_control_enabled = options.get(
            CONF_EXTRA_PV_CONTROL_ENABLED, DEFAULT_EXTRA_PV_CONTROL_ENABLED
        )
        if (extra_pv_switch_entities or extra_pv_hub) and extra_pv_control_enabled:
            extra_pv_state = dispatch.decide_extra_pv_state(hour, cur_soc)
            if extra_pv_state != self._last_extra_pv_state:
                turn_on = extra_pv_state == dispatch.ExtraPvState.ON
                if extra_pv_switch_entities:
                    # Each installation's switch (on = producing):
                    # homeassistant.turn_on/off works for a switch and an
                    # input_boolean alike.
                    target = ", ".join(extra_pv_switch_entities)
                    service: tuple[str, str, dict[str, Any]] = (
                        "homeassistant",
                        "turn_on" if turn_on else "turn_off",
                        {"entity_id": extra_pv_switch_entities},
                    )
                else:
                    # Set up before the switch: the Modbus hub settings.
                    value = int(
                        options.get(CONF_EXTRA_PV_MODBUS_ON_VALUE, DEFAULT_EXTRA_PV_MODBUS_ON_VALUE)
                        if turn_on
                        else options.get(
                            CONF_EXTRA_PV_MODBUS_OFF_VALUE, DEFAULT_EXTRA_PV_MODBUS_OFF_VALUE
                        )
                    )
                    slave = int(
                        options.get(CONF_EXTRA_PV_MODBUS_SLAVE, DEFAULT_EXTRA_PV_MODBUS_SLAVE)
                    )
                    address = int(
                        options.get(CONF_EXTRA_PV_MODBUS_ADDRESS, DEFAULT_EXTRA_PV_MODBUS_ADDRESS)
                    )
                    target = f"hub {extra_pv_hub}, slave {slave}, register {address} = {value}"
                    service = (
                        "modbus",
                        "write_register",
                        {"hub": extra_pv_hub, "slave": slave, "address": address, "value": value},
                    )
                LOGGER.info(
                    "dispatch: extra PV -> %s (%s) — %s",
                    extra_pv_state.name,
                    target,
                    "switching" if control_enabled else "control disabled, not switching",
                )
                written = True
                if control_enabled:
                    try:
                        await self.hass.services.async_call(*service, blocking=True)
                    except Exception as err:  # noqa: BLE001 -- any failure: retry, keep the battery going
                        # The extra PV installation is unreachable: try again
                        # next cycle, but never let it stop the battery's own
                        # dispatch below.
                        if not self._extra_pv_unreachable:
                            LOGGER.error(
                                "dispatch: extra PV unreachable (%s) -- retrying every cycle",
                                err,
                            )
                        self._extra_pv_unreachable = True
                        written = False
                if written:
                    if self._extra_pv_unreachable:
                        LOGGER.info("dispatch: extra PV reachable again")
                    self._extra_pv_unreachable = False
                    self._last_extra_pv_state = extra_pv_state

        # Once-per-day budget persistence — schedule.py's DP now maintains
        # charge_on_grid_used/discharge_used itself (see
        # _calculate_best_schedule's forward trace), including deciding
        # when a rate-capped, multi-hour grid-charge session has actually
        # completed (see _evaluate_hour_action). This just detects the
        # False->True transition and persists it, so a restart doesn't
        # forget it already happened today.
        if schedule_day is not None:
            budget_newly_used = (
                schedule_day.charge_on_grid_used and not self._last_charge_on_grid_used
            ) or (schedule_day.discharge_used and not self._last_discharge_used)
            # Also when a spent session's hour changes (e.g. only known once
            # the past hours were restored), so storage has the right one.
            spent_hours = (
                schedule_day.index_charge if schedule_day.charge_on_grid_used else None,
                schedule_day.index_discharge if schedule_day.discharge_used else None,
            )
            hours_changed = spent_hours != self._last_spent_hours and any(
                hour is not None for hour in spent_hours
            )
            self._last_charge_on_grid_used = schedule_day.charge_on_grid_used
            self._last_discharge_used = schedule_day.discharge_used
            self._last_spent_hours = spent_hours
            if persist_daily_limit and (budget_newly_used or hours_changed):
                await self.hass.async_add_executor_job(
                    storage.store_dispatch_daily_state,
                    db_path,
                    now.year,
                    now.month,
                    now.day,
                    schedule_day.charge_on_grid_used,
                    schedule_day.discharge_used,
                    schedule_day.index_charge,
                    schedule_day.index_discharge,
                )

        if self._manual_override is not None:
            # Applied to a *copy* of the hour, not the schedule coordinator's
            # actual Day — a manual override is a deliberate, temporary
            # operator intervention, not a redefinition of what the
            # scheduler decided. The "Schedule current/next hour action"
            # sensors keep showing the scheduler's own choice throughout;
            # only this coordinator's decision (and the log/dispatch_current_
            # mode sensor) reflects the override.
            override_charge, override_cutoff_soc = self._manual_override
            hour = replace(
                hour,
                charge=override_charge,
                cutoff_soc=override_cutoff_soc
                if override_cutoff_soc is not None
                else hour.cutoff_soc,
            )

        # A time slot covering this hour (a manual override goes first): its
        # action, with its SOC and power. The plan already has the slot's
        # action; applied here too so it holds when there's no plan.
        slot = None if self._manual_override is not None else slot_at(options, now)
        if slot is not None:
            cutoff_soc = slot.soc
            if cutoff_soc is None:
                cutoff_soc = (
                    hour.cutoff_soc
                    if hour.charge == slot.action
                    else _SLOT_DEFAULT_CUTOFF[slot.action]
                )
            hour = replace(hour, charge=slot.action, cutoff_soc=cutoff_soc)

        client = self._modbus_coordinator.client

        try:
            cur_dispatch_param = await client.async_get_dispatch_param()
            cur_feed_in_percentage = await client.async_get_max_feed_into_grid()
        except AlphaEssLocalApiClientAuthenticationError as exception:
            raise UpdateFailed(exception) from exception
        except AlphaEssLocalApiClientError as exception:
            raise UpdateFailed(exception) from exception

        dispatch_config = dispatch.DispatchConfig(
            usable_battery_capacity=options.get(CONF_USABLE_BATTERY_CAPACITY, 0),
            max_grid_load=_effective_max_grid_load_wh(self.hass, self.config_entry),
        )
        if slot is not None and slot.power is not None:
            dispatch_config = replace(
                dispatch_config,
                max_charge_power=slot.power,
                max_discharge_power=slot.power,
            )
        decision = dispatch.decide_dispatch(
            hour, cur_soc, dispatch_config, hour.estimated_house_load
        )
        decision = self._regulate_grid_charge(
            decision, hour, dispatch_config, control_enabled, hour_start, now
        )
        await self._record_dispatch(db_path, now, decision, control_enabled)

        already_set = (
            not hour_start
            and dispatch.dispatch_params_equal(cur_dispatch_param, decision.param)
            and cur_feed_in_percentage == decision.target_feed_in_percentage
            and (
                decision.param.mode != DispatchMode.STATE_OF_CHARGE_CONTROL
                or cur_dispatch_param.duration > 0
            )
        )
        if already_set:
            LOGGER.debug("dispatch: mode/feed-in already set as required")
            self._last_hour = now.hour
            return decision

        # Provider-override detection (energy provider / grid operator
        # remotely put the inverter into State-of-Charge-Control itself,
        # e.g. FCAS/demand-response participation) — back off and let it
        # stand rather than fight it, unless we're about to run our own
        # planned negative-price grid charge and already have enough SOC.
        allow_provider_control = str(now.hour) in options.get(
            CONF_ALLOW_PROVIDER_CONTROL_HOURS, DEFAULT_ALLOW_PROVIDER_CONTROL_HOURS
        )
        if (
            cur_soc >= SOC_MAX_CHARGE_PROVIDER
            and schedule_day is not None
            and schedule_day.index_charge >= 0
            and schedule_day.hour[schedule_day.index_charge].earning == Earning.EARNING_ON_USE
            and now.hour <= schedule_day.index_charge
            and cur_dispatch_param.power >= 0
        ):
            allow_provider_control = False

        provider_active = (
            allow_provider_control
            and (
                self._last_set_dispatch_param is None
                or self._last_set_dispatch_param.mode != DispatchMode.STATE_OF_CHARGE_CONTROL
            )
            and cur_dispatch_param.started
            and cur_dispatch_param.mode == DispatchMode.STATE_OF_CHARGE_CONTROL
            and cur_dispatch_param.power != 0
        )
        if provider_active:
            if hour_start or self._provider_charging_power != cur_dispatch_param.power:
                self._provider_charging_power = cur_dispatch_param.power
                LOGGER.info(
                    "dispatch: provider controlled operation active: %d W (%s)",
                    cur_dispatch_param.power,
                    "charging" if cur_dispatch_param.power > 0 else "discharging",
                )
            if cur_dispatch_param.power < 0:
                # Provider is discharging — turn PV on to maximize revenue.
                if control_enabled:
                    await client.async_set_dispatch_param(replace(cur_dispatch_param, pv_on=True))
                else:
                    LOGGER.info(
                        "dispatch: would enable PV during provider discharge — "
                        "control disabled, not writing"
                    )
            quarter = now.minute // 15
            hour.provider_override[quarter].valid = True
            hour.provider_override[quarter].power_setting = cur_dispatch_param.power
            self._last_hour = now.hour
            return decision

        LOGGER.info(
            "dispatch: setting mode %s (power=%d W, cutoff=%.1f%%, PV %s), feed-in %d%% — %s",
            dispatch.set_dispatch_msg(decision.param.mode),
            decision.param.power,
            decision.param.cutoff_soc / 10,
            "on" if decision.param.pv_on else "off",
            decision.target_feed_in_percentage,
            "writing" if control_enabled else "control disabled, not writing",
        )
        if control_enabled:
            await client.async_set_max_feed_into_grid(decision.target_feed_in_percentage)
            await client.async_set_dispatch_param(decision.param)
            self._grid_charge_written_at = now

        if self._provider_charging_power != 0:
            self._provider_charging_power = 0
            self._last_read_dispatch_param = None
            self._last_set_dispatch_param = None
            LOGGER.info("dispatch: provider controlled operation terminated")

        self._last_read_dispatch_param = cur_dispatch_param
        self._last_set_dispatch_param = decision.param
        self._last_hour = now.hour
        return decision


async def async_handle_hourly_rollover(
    schedule_coordinator: AlphaEssLocalScheduleCoordinator, _now: datetime
) -> None:
    """Port of DoHourlyWork's re-schedule trigger."""
    await schedule_coordinator.async_request_refresh()


def watch_for_source_recovery(
    source_coordinator: DataUpdateCoordinator[dict[str, Day]],
    schedule_coordinator: AlphaEssLocalScheduleCoordinator,
) -> Callable[[], None]:
    """Re-trigger a schedule recompute the first time `source_coordinator`
    (prices or solar) goes from "no valid today" to "valid today".

    Covers the startup race where schedule_coordinator's own first refresh
    runs before prices/solar have real data yet (their own
    `_StartupRaceRetryHelper` retries and recovers within seconds, but that
    only refreshes *their* data -- nothing otherwise tells schedule_coordinator
    to look again, so it would silently keep planning around a
    partial/empty day until the next natural hourly trigger, up to an hour
    later). Only fires on that specific False->True transition, not on
    every regular ~30-minute refresh, so schedule.py's deliberately-not-
    polled DP doesn't start rerunning on that cadence too.

    Returns the unsubscribe callable (pass to `entry.async_on_unload`).
    """

    def _real(today: Day | None) -> bool:
        # Valid data from a source -- not a kept or estimated stand-in
        # (yesterday's prices after a restart, the last known forecast).
        return bool(today and today.valid and not today.kept)

    had_real = _real((source_coordinator.data or {}).get("today"))

    def _on_source_updated() -> None:
        nonlocal had_real
        now_real = _real((source_coordinator.data or {}).get("today"))
        if now_real and not had_real:
            source_coordinator.hass.async_create_task(schedule_coordinator.async_request_refresh())
        had_real = now_real

    return source_coordinator.async_add_listener(_on_source_updated)


async def async_handle_daily_rollover(
    hass: HomeAssistant,
    entry: ConfigEntry,
    solar_coordinator: SolarCoordinator,
    schedule_coordinator: AlphaEssLocalScheduleCoordinator,
    _now: datetime,
) -> None:
    """Port of DoDailyWork's mean-data recompute + rebuild-and-reschedule."""
    options = extra_pv_options(hass, entry)
    # The forecast covers roof and extra installation, so learn against both.
    pv_power = options.get(CONF_PV_POWER, 0) + options.get(CONF_EXTRA_PV_POWER_CAPACITY, 0)
    db_path = get_db_path(hass, entry)
    await hass.async_add_executor_job(storage.calculate_and_store_mean_data, db_path, pv_power)
    await hass.async_add_executor_job(
        storage.learn_forecast_spread, db_path, pv_power, scenario_percentiles()
    )
    await solar_coordinator.async_request_refresh()
    await schedule_coordinator.async_request_refresh()
