import type { ReportLayout } from "./report-layout-preview";
import { DAYS, type SiteSettings } from "./new-site-settings";
import { usualOpeningDays } from "./site-region";

/**
 * Ready-made starting points for a new site by the kind of building it is: its usual hours (and what they mean), the
 * report layout, and what an energy manager looks at first there, which is saved as the site's notes so the advisor
 * and its reports start from it. Everything stays editable in the next step and later on the Facility pages.
 *
 * These are meant to get better as industry experts review them: change the hours, layout or notes here.
 */
export type BuildingType = "office" | "retail" | "warehouse" | "estate" | "home";
export const BUILDING_TYPES: readonly BuildingType[] = ["office", "retail", "warehouse", "estate", "home"];

type BuildingTemplate = {
  hours: (settings: SiteSettings) => SiteSettings["hours"];
  layout: ReportLayout;
  /** Saved in English, like other configuration, whatever language the site is created in. */
  notes: string;
};

const weekdays = (settings: SiteSettings) => usualOpeningDays(settings.country, settings.state || undefined);

export const BUILDING_TEMPLATES: Record<BuildingType, BuildingTemplate> = {
  office: {
    hours: settings => ({ days: weekdays(settings), from: "08:00", to: "18:00" }),
    layout: "review",
    notes: [
      "Building type: office.",
      "What to look at first: use outside office hours (the base load at night, at weekends and on public holidays), air-conditioning starting long before people arrive or running after they leave, lights left on in empty areas, and servers or other equipment that never switch off.",
      "A well-run office uses at night and at weekends well under a third of what it uses on a busy afternoon.",
    ].join("\n"),
  },
  retail: {
    hours: () => ({ days: [...DAYS], from: "10:00", to: "22:00" }),
    layout: "review",
    notes: [
      "Building type: retail (shops, malls, food and beverage).",
      "What to look at first: lights, signage and air-conditioning switched on long before opening or left on after closing, display and signage lighting timers, fridges and chillers running steadily all night, and weekend peaks.",
      "Use should rise shortly before opening, stay level while open and fall soon after closing.",
    ].join("\n"),
  },
  warehouse: {
    hours: settings => ({ days: weekdays(settings).includes("saturday") ? weekdays(settings) : [...weekdays(settings), "saturday"], from: "07:00", to: "19:00" }),
    layout: "review",
    notes: [
      "Building type: warehouse or logistics.",
      "What to look at first: high-bay lighting left on in empty aisles, forklift and battery charging (when it runs, and whether it can move to off-peak hours), compressors and dock doors, and use on days the warehouse is closed.",
      "Charging and cold rooms can run at night; most other loads should follow the shifts.",
    ].join("\n"),
  },
  estate: {
    hours: () => ({ days: [...DAYS], from: "19:00", to: "07:00", meaning: "lights_on" }),
    layout: "review",
    notes: [
      "Building type: town council estate (common-area lighting, lifts, water pumps).",
      "The hours are when the lights should be on (at night). What to look at first: lighting on in the daytime, lights-on timers set too early or switching off too late, emergency lights drawing power in the day, lift and pump use at night, and meters that go quiet, which is often a tripped circuit or a gateway that has lost power or internet.",
      "Most use should fall inside the lights-on hours.",
    ].join("\n"),
  },
  home: {
    hours: () => null,
    layout: "full",
    notes: [
      "Building type: home or apartment.",
      "What to look at first: standby use through the night, air-conditioning hours, water heaters, and large appliances; compare weekdays with weekends.",
      "Homes pay the household electricity rate: check the price is the home's own rate.",
    ].join("\n"),
  },
};

/** The new site's settings with the building type's hours. Malaysian homes leave the price for later: the presets are non-domestic. */
export function applyBuildingTemplate(settings: SiteSettings, type: BuildingType): SiteSettings {
  const template = BUILDING_TEMPLATES[type];
  return {
    ...settings,
    hours: template.hours(settings),
    ...(type === "home" && settings.country === "MY" ? { price: null } : {}),
  };
}
