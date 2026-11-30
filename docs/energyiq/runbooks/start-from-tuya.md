# Start a site from Tuya

A site with no meters yet can be set up straight from its Tuya account, with no readings file: Facility → Live
connection → **Start from Tuya**. EnergyX reads the chosen meters' last 7 days from Tuya (Tuya keeps about 7 days),
creates one meter per device, publishes the readings, matches each meter to its device and turns on the daily update.

Before starting, the Tuya cloud project must be able to see the devices: on platform.tuya.com, open the cloud project →
Devices → Link App Account, and scan the QR code with the Tuya or Smart Life app that holds the meters. The project's
IoT Core service must be active. Enter the project's Access ID and Access Secret in EnergyX yourself; never send them
over chat or email.

Once connected, a status box shows the Access ID and what the account holds: all devices, the ones that can be meters
(online and offline), gateways (offline ones are named, since meters behind them cannot send readings) and how many are
ticked. **Refresh list** asks Tuya again and keeps the ticks.

One Tuya cloud project can hold several sites' devices (SKTC's account also holds all of Tuya Office's meters). A device
another site already reads, through its own live connection or the server settings, is marked **Connected to another
site** (or the site's name when it belongs to the same client) and is left unticked; bulk ticking skips it. Devices of
a site with no live connection cannot be recognised, so check the list.

There are two ways to choose the meters.

## Tick devices from Tuya's list

EnergyX lists the account's devices (gateways are left out). Tick the ones that are meters. Meter names are the Tuya
device names; rename them later if needed.

The search box filters by name, device type or online / offline (every word must match). Pasting device IDs (one, or a
column copied from Excel) shows exactly those devices, lists the IDs the account does not have and flags gateways;
**Tick only these N** then ticks exactly that list.

## Connect from a device list

Use this when the site gives you its own list, for example 20 meters across blocks 264E and 264F. Choose **Paste your
device list** and paste the cells copied from Excel, or choose **Load an Excel or CSV file** and pick the site's sheet
(`.xlsx`, `.xlsm`, `.csv`, `.tsv` or `.txt`). One meter per line:

| Column | Needed | Example |
| --- | --- | --- |
| Meter name | yes | `264E Lighting L1` |
| Tuya device ID | yes | `bf0123456789abcdef01` |
| Block or area | no | `264E` |
| What it powers | no | `Corridor lights` |

A header row is fine and the columns can be in any order when it names them (Device Name, Device ID, Block, What it
powers; also Meter Name, Meter Device ID, Block Number and Meter Tracking Location); without a header the order above
is used, and other columns such as daily readings are ignored. A sheet that names each block once, on its own row above
that block's meters, works as it is: with a block column, a row holding only the block sets it for the meters below.
A title above the header row (up to five lines of a single piece of text) is skipped. An Excel file is read in the
browser (`read-excel-file`, first sheet); rows after the last one holding a device ID, such as notes or questions
below the meters, are dropped, and the XML escapes the reader leaves in cell text (`&amp;`) are decoded. Old binary
`.xls` and `.xlsb` files can't be read: save them as `.xlsx` or CSV, or copy and paste the cells. A
name used in more than one block gets the block in front ("264F Emergency Lighting") so meters stay tell-apart. **Check the list** asks Tuya about every ID and shows, per line,
whether the device was found, is not in this account, is a gateway, is listed twice, or is missing a name or a valid
ID. Lines not found are left out; fix the IDs or link the app account that holds them, then check again.

**Connect N meters** then runs the same steps as above, with the list's names as the meter names ("264E Lighting L1 ·
Corridor lights" when the list says what it powers). When lines have a block or area, the site is grouped into one
location per block with its meters below it; meters without one go on the main board. Every meter adds up to its block
and to the site; no meter is treated as an incoming total.

Device IDs are on the cloud project's Devices page, or in the Tuya app: open the device → ✎ → Device information →
Virtual ID. The browser only ever sends the IDs you typed; EnergyX sends back opaque references, not device IDs. To find
pasted IDs in the tick list, the browser derives the same reference from each ID (`liveDeviceRefFor`, matching the
server's `liveDeviceRef`), so device IDs are still never sent to the browser.

## Meters that turn off with their lights

Some lighting meters take their power from the circuit they measure, after the timer or photocell that switches the
lights. They stop talking to Tuya every day while the lights are off (SKTC's *Pavilion linkway* meters report every
hour from about 19:25 to 06:25 and go silent for 12–13 hours). Tuya reports them offline, so without a hint EnergyX
shows **Device offline** all day and, once alert emails are on, sends a "went offline" email every morning.

Mark such a meter in **Facility → Floor layout → Edit** on the meter: **Turns off with its lights** (stored as
`presentation.off_with_lights: "yes"` on the meter mapping row; it changes no totals, so the confirmed totals stay).
The meter then:

- shows **Off with the lights** (grey) in Live connection while it has been offline for less than 16 hours;
- counts as offline only after 16 hours (`OFF_WITH_LIGHTS_ALERT_AFTER_MS` in `energy-live-status.ts`), in the Live now
  offline list, Data availability and the offline alert email. A meter still off after a whole night is a real fault.

The real fix on site is to power the meter from an unswitched supply, so it stays online all day.


## The daily update and readings sent late

Every site connected to Tuya (the server-configured site, sites connected in the app, and every new site) updates
once a day at its own hour, 02:00 Singapore time by default. A normal night is one pass that asks Tuya again for the
last week, as far as Tuya keeps readings (7 days, starting an hour inside the limit so the request is never refused).
A meter that was offline usually sends only its new running total when it is back, and the energy is spread over the
outage as an estimate (paler, striped bars). Some meters or gateways also upload the readings they stored meanwhile,
dated when they were taken, sometimes days later; the weekly reach picks those up and they replace the estimate.

A first sync, or a backlog of more than about a day (after an outage of the server or the Tuya account), still goes in
capped catch-up passes from where the last sync stopped (`resolveScheduledTuyaSyncWindow`, `TUYA_NIGHTLY_REREAD_MS`
and `extendTuyaSyncWindowForLateReadings` in `energy-tuya-sync-runner.ts`; the decision is in `energy-tuya-scheduler.ts`).
A failed night is tried again on each of the next three hours.
