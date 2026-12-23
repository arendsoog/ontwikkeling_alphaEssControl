"""Constants for the AlphaESSControl integration."""

from datetime import timedelta
from logging import Logger, getLogger

LOGGER: Logger = getLogger(__package__)

DOMAIN = "alpha_ess_local"
DEFAULT_NAME = "AlphaESS"
DEFAULT_PORT = 502
SCAN_INTERVAL = timedelta(seconds=30)

# Right after a (re)start, other integrations (prices, EV charger, extra
# PV) may not have loaded yet: a missing source is only logged as an error
# when it's still missing after this.
STARTUP_GRACE = timedelta(minutes=5)
# A price Day's source while today's prices are missing and yesterday's
# stand in for them.
PRICE_SOURCE_YESTERDAY = "yesterday"
# How long the dispatch holds the inverter as it is while the plan is from
# an earlier hour, or priced like yesterday right after a start, before it
# acts on that plan after all.
PLAN_WAIT = timedelta(minutes=2)
# A plan older than this, or from another day, isn't followed any more:
# the dispatch falls back to the safe default (charge from PV only, feed
# in) until the planning works again -- not yesterday's grid charge.
PLAN_MAX_AGE = timedelta(hours=2)

# Options flow: device physical specs (config.ini [General])
# CONF_PV_POWER is not itself a form field -- it's computed from
# CONF_PV_PANEL_WP * CONF_PV_PANEL_COUNT each time an options section is
# submitted (config_flow.py's _async_section) and stored alongside them, so
# every other reader (e.g. orchestrator.py's solar-regression calibration)
# keeps consuming a single total wattage. Entering Wp-per-panel and panel
# count separately is much harder to fat-finger than one raw watt total.
CONF_PV_POWER = "pv_power"
CONF_PV_PANEL_WP = "pv_panel_wp"
CONF_PV_PANEL_COUNT = "pv_panel_count"
CONF_USABLE_BATTERY_CAPACITY = "usable_battery_capacity"
CONF_INVERTER_NOMINAL_POWER = "inverter_nominal_power"

# Options flow: pricing (config.ini [General])
CONF_PROVIDER_USE_FEE = "provider_use_fee"
CONF_PROVIDER_RETURN_FEE = "provider_return_fee"
CONF_VAT_PERCENTAGE = "vat_percentage"
DEFAULT_PROVIDER_USE_FEE = 0.01815
DEFAULT_PROVIDER_RETURN_FEE = 0.01815
DEFAULT_VAT_PERCENTAGE = 21
# Some contracts (e.g. Belgian Frank Energie's teruglevering formula) are
# explicitly VAT-exempt on the feed-in/return price while still taxing use
# normally -- off by default so every existing installation keeps applying
# VAT to both sides, matching prior behavior.
CONF_APPLY_VAT_ON_RETURN = "apply_vat_on_return"
DEFAULT_APPLY_VAT_ON_RETURN = True
# Netbeheerder ("Afname") per-kWh network cost -- separate from
# CONF_PROVIDER_USE_FEE (the energy *supplier's* fee) and from
# CONF_PEAK_LOAD_THIS_MONTH_ENTITY/max_grid_load (the capaciteitstarief,
# billed on peak kW, not per kWh). Day/night differentiated since Belgian
# digital-meter net tariffs commonly are; only ever applied where the real
# tariff state is known (live DSMR sampling), never to the forward-looking
# DP schedule -- see orchestrator.py's _dsmr_tariff_indicator.
CONF_NETWORK_USE_FEE_NORMAL = "network_use_fee_normal"
CONF_NETWORK_USE_FEE_LOW = "network_use_fee_low"
DEFAULT_NETWORK_USE_FEE = 0.0

# Options flow: price source entities (config.ini [General])
# Each references an existing sensor entity from another HA integration
# (e.g. the ENTSO-e / Frank Energie HACS integrations) that already provides
# that data — including any country/zone setup, done once in that
# integration rather than duplicated here. No raw tokens are stored.
CONF_ENTSOE_PRICE_ENTITY = "entsoe_price_entity"
CONF_FRANK_ENERGIE_PRICE_ENTITY = "frank_energie_price_entity"
# The price entities in the order they're tried (the first with prices is
# used, the rest are backups) -- replaces the two entities above and
# CONF_PRICE_SOURCE_PRIMARY, which are still read until prices are saved.
CONF_PRICE_ENTITIES = "price_entities"

# Options flow: solar forecast source config entries (config.ini [General])
# Unlike the price sources above, these reference *config entries* (not
# entities) — Forecast.Solar and Solcast both expose their full hourly
# forecast only via HA's "energy platform" cross-integration hook
# (async_get_solar_forecast(hass, config_entry_id)), not an entity attribute.
# Each is a *list* of entry IDs (checkbox multi-select): a roof with more
# than one orientation (e.g. east + west) needs one Forecast.Solar entry per
# plane, and those planes' forecasts are summed together — see solar.py.
CONF_FORECAST_SOLAR_ENTRIES = "forecast_solar_entries"
CONF_SOLCAST_ENTRIES = "solcast_entries"
DEFAULT_FORECAST_SOLAR_ENTRIES: list[str] = []
DEFAULT_SOLCAST_ENTRIES: list[str] = []
# One sensor per solar forecast location, standing for its config entry, in
# the order the sources are tried -- replaces the two lists above and
# CONF_SOLAR_SOURCE_PRIMARY, which are still read until it's saved.
CONF_SOLAR_FORECAST_ENTITIES = "solar_forecast_entities"

# Options flow: optional local sensors (config.ini [General])
# "extra" = a second, separately-metered PV installation besides the main
# roof array (config.ini's ShellyPMPVPower/ShellyPMNetworkName) — not
# necessarily garage-located, just wherever the extra array/meter is.
CONF_EXTRA_PV_POWER_ENTITY = "extra_pv_power_entity"
# Its power sensors, summed, and the switch that turns it off at negative
# prices -- replace CONF_EXTRA_PV_POWER_ENTITY and the Modbus hub settings
# below, still read until saved (see extra_pv.py).
CONF_EXTRA_PV_POWER_ENTITIES = "extra_pv_power_entities"
CONF_EXTRA_PV_SWITCH_ENTITY = "extra_pv_switch_entity"
# Same Wp-per-panel * panel-count split as CONF_PV_POWER above -- see its
# comment.
CONF_EXTRA_PV_POWER_CAPACITY = "extra_pv_power_capacity"
CONF_EXTRA_PV_PANEL_WP = "extra_pv_panel_wp"
CONF_EXTRA_PV_PANEL_COUNT = "extra_pv_panel_count"
# Each PV installation is a subentry of this type, holding the power, string
# and switch entities and the panels above (see extra_pv.py). The rest of the
# integration reads them together under the option keys, the switches listed
# under CONF_EXTRA_PV_SWITCH_ENTITIES.
SUBENTRY_PV_INSTALLATION = "pv_installation"
CONF_EXTRA_PV_SWITCH_ENTITIES = "extra_pv_switch_entities"
# An installation's total-production counter (kWh), for the panel's daily
# total; all installations' listed under CONF_EXTRA_PV_ENERGY_ENTITIES.
CONF_EXTRA_PV_ENERGY_ENTITY = "extra_pv_energy_entity"
CONF_EXTRA_PV_ENERGY_ENTITIES = "extra_pv_energy_entities"

# Options flow: extra-PV price-based on/off control. A Modbus write to a
# *different* device (e.g. a second SMA inverter) via HA's core `modbus`
# integration's `write_register` service — not the same Modbus connection
# api.py uses for the AlphaESS inverter itself. The register layout isn't
# the same for every SMA installation, so hub/slave/address/values are all
# user-configurable rather than hardcoded. CONF_EXTRA_PV_CONTROL_ENABLED is
# a dedicated feature toggle (default off) — separate from
# CONF_CONTROL_ENABLED below — so the hub/register config can be entered
# once and paused/resumed without clearing it. Even when enabled, an actual
# Modbus write still only happens when CONF_CONTROL_ENABLED (the master
# real-write switch) is also on; otherwise this only logs its decision.
CONF_EXTRA_PV_CONTROL_ENABLED = "extra_pv_control_enabled"
CONF_EXTRA_PV_MODBUS_HUB = "extra_pv_modbus_hub"
CONF_EXTRA_PV_MODBUS_SLAVE = "extra_pv_modbus_slave"
CONF_EXTRA_PV_MODBUS_ADDRESS = "extra_pv_modbus_address"
CONF_EXTRA_PV_MODBUS_ON_VALUE = "extra_pv_modbus_on_value"
CONF_EXTRA_PV_MODBUS_OFF_VALUE = "extra_pv_modbus_off_value"
DEFAULT_EXTRA_PV_CONTROL_ENABLED = False
DEFAULT_EXTRA_PV_MODBUS_SLAVE = 1
DEFAULT_EXTRA_PV_MODBUS_ADDRESS = 0
DEFAULT_EXTRA_PV_MODBUS_ON_VALUE = 100
DEFAULT_EXTRA_PV_MODBUS_OFF_VALUE = 0

CONF_HOUSE_LOAD_POWER_ENTITY = "house_load_power_entity"
# The smart meter's sensors, each picked on its own (see meter.py) --
# replace CONF_HOUSE_LOAD_POWER_ENTITY, which is still read until saved.
CONF_GRID_IMPORT_POWER_ENTITY = "grid_import_power_entity"
CONF_GRID_EXPORT_POWER_ENTITY = "grid_export_power_entity"
CONF_GRID_TARIFF_ENTITY = "grid_tariff_entity"
# Optional EV charger sensors -- display only, not used for control: live
# power (the panel's energy-flow scene splits the house load into rooms and
# charger) and the cumulative energy counter (per-day totals in the panel).
# Which source is tried first when both are configured; the other is the
# fallback when the first has no data (for that day).
CONF_PRICE_SOURCE_PRIMARY = "price_source_primary"
PRICE_SOURCE_ENTSOE = "entsoe"
PRICE_SOURCE_FRANK_ENERGIE = "frank_energie"
DEFAULT_PRICE_SOURCE_PRIMARY = PRICE_SOURCE_ENTSOE
CONF_SOLAR_SOURCE_PRIMARY = "solar_source_primary"
SOLAR_SOURCE_FORECAST_SOLAR = "forecast_solar"
SOLAR_SOURCE_SOLCAST = "solcast"
DEFAULT_SOLAR_SOURCE_PRIMARY = SOLAR_SOURCE_FORECAST_SOLAR

# Power per string (MPPT) of the extra PV installation -- display only (the
# panel's extra-PV card). Empty with an SMA-integration source = that
# integration's own per-string sensors.
CONF_EXTRA_PV_STRING_ENTITIES = "extra_pv_string_entities"

# One EV charger's sensors -- replaced by the lists below, still read until
# the section is saved (see consumers.py).
CONF_EV_CHARGER_POWER_ENTITY = "ev_charger_power_entity"
CONF_EV_CHARGER_ENERGY_ENTITY = "ev_charger_energy_entity"
# Consumers left out of the learned house load: the EV chargers' power
# sensors and total-energy counters (also shown in the panel), and other
# consumers' power sensors (a heat pump, ...).
CONF_EV_CHARGER_POWER_ENTITIES = "ev_charger_power_entities"
CONF_EV_CHARGER_ENERGY_ENTITIES = "ev_charger_energy_entities"
CONF_EV_CHARGER_PHASE_ENTITIES = "ev_charger_phase_entities"
CONF_EXCLUDED_LOAD_ENTITIES = "excluded_load_entities"
# Each EV charger is a subentry of this type, with its power and energy
# sensor and its power per phase (see consumers.py).
SUBENTRY_EV_CHARGER = "ev_charger"
# Each other consumer (a heat pump, ...) is a subentry of this type, with
# its power and total-energy sensor; their power sensors are read together
# under CONF_EXCLUDED_LOAD_ENTITIES.
SUBENTRY_CONSUMER = "consumer"
CONF_CONSUMER_POWER_ENTITY = "consumer_power_entity"
CONF_CONSUMER_ENERGY_ENTITY = "consumer_energy_entity"
# Its power per phase (L1, L2, L3), for its card in the panel. Optional.
CONF_CONSUMER_PHASE_ENTITIES = "consumer_phase_entities"
# Per EV charger/consumer: whether its power is left out of the learned
# house load (on) or counts as ordinary house load (off). The power sensors
# left out are listed under CONF_EXCLUDED_POWER_ENTITIES.
CONF_EXCLUDE_FROM_LEARNING = "exclude_from_learning"
DEFAULT_EXCLUDE_FROM_LEARNING = True
CONF_EXCLUDED_POWER_ENTITIES = "excluded_power_entities"
# Per EV charger/consumer: its highest power (W), the top of the gauge on
# its card in the panel. Optional; an EV charger's is suggested at 11 kW
# (three-phase 16 A).
CONF_MAX_POWER = "max_power"
DEFAULT_EV_CHARGER_MAX_POWER = 11000

# Options flow: scheduler tuning (config.ini [Daily])
CONF_ALLOW_PROVIDER_CONTROL_HOURS = "allow_provider_control_hours"
DEFAULT_ALLOW_PROVIDER_CONTROL_HOURS: list[str] = []
# Fixed time slots (time_slots.py), set from the panel.
CONF_TIME_SLOTS = "time_slots"
# Minimum daily profit (EUR) the optimized schedule must clear over the
# baseline before it's used instead of falling back — not an options-flow
# field: a live-adjustable `number` entity (number.py), same "Bediening"
# pattern as the SOC bounds. Stored there in whole cents (0-100 slider);
# DEFAULT_DAILY_MIN_PROFIT stays in EUR since that's the unit
# ScheduleConfig/schedule.py actually consume.
DEFAULT_DAILY_MIN_PROFIT = 0.40

# Scheduler SOC bounds. Previously hardcoded (data.py's
# SOC_MAX/SOC_MAX_CHARGE_ON_GRID/SOC_MIN_DISCHARGE_AFTER) — the user wants
# to tune these themselves, live: a lower ceiling on positive-price hours
# (battery lifespan), a higher one on negative-price hours (take full
# advantage — "maximale netontlasting"), and the floor the scheduler won't
# discharge the battery below when it deliberately chooses to discharge
# (also lifespan). Not options-flow fields — each is its own live-adjustable
# `NumberEntity` directly on this integration's device (number.py), the
# same "Bediening" pattern other integrations (e.g. Alfen Wallbox) use for
# device settings, rather than a value tucked away in a settings dialog.
# DEFAULT_* seed each entity's initial value and are what orchestrator.py
# falls back to if the entity is ever genuinely unavailable.
DEFAULT_MAX_SOC_POSITIVE_PRICE = 90.0
DEFAULT_MAX_SOC_NEGATIVE_PRICE = 100.0
DEFAULT_MIN_SOC_DISCHARGE = 20.0

# Max grid load (kW) during the scheduler's own deliberate grid-charge
# (CHARGING_ON_GRID) — caps house load + charge power together, not just the
# charge power alone, so the DP won't push the total grid import peak above
# this. Aimed at Belgian "capaciteitstarief"/capaciteitskost, which is billed
# on your highest 15-minute grid-import peak per month — keeping that peak
# low is the whole point of this slider, independent of any price-arbitrage
# reasoning elsewhere in the scheduler. Same "Bediening" live-slider pattern
# as the SOC bounds above (number.py); default matches schedule.py's existing
# hardcoded CHARGE_LIMIT (10 kW) so a caller that doesn't pass it, or an
# installation that hasn't touched the slider yet, keeps prior behavior.
DEFAULT_MAX_GRID_LOAD = 10.0

# Optional entity pointing at an external "peak load this month" sensor
# (e.g. a P1/DSMR-derived template sensor tracking the month's highest
# 15-min-average grid-import power). The capaciteitstarief bills on that one
# monthly peak regardless of how many times it's reached — so once a peak
# higher than max_grid_load has already occurred this month (from house load
# alone, which this integration can't control), charging up to that
# already-paid-for level costs nothing extra. Treated as a floor, not a
# ceiling: the *effective* cap used each cycle is
# max(max_grid_load slider, this sensor's current value) — never lower than
# the slider. Optional; if unset or unavailable, the slider alone applies
# (today's behavior).
CONF_PEAK_LOAD_THIS_MONTH_ENTITY = "peak_load_this_month_entity"

# Options flow: dispatch control (Phase 7b)
# CONF_CONTROL_ENABLED is the master switch for real writes to the inverter
# (async_set_dispatch_param/async_set_max_feed_into_grid) — default off, so
# the dispatch coordinator only ever computes and logs its decision until
# the user explicitly flips this on themselves.
CONF_CONTROL_ENABLED = "control_enabled"
DEFAULT_CONTROL_ENABLED = False
# Whether the once-per-day grid-charge/discharge budget survives a Home
# Assistant restart (persisted to the SQLite DB) or resets like the
# original C program's plain in-memory state.
CONF_PERSIST_DAILY_CHARGE_LIMIT = "persist_daily_charge_limit"
DEFAULT_PERSIST_DAILY_CHARGE_LIMIT = True
