import { describe, expect, it } from "vitest";

import { applyBuildingTemplate, BUILDING_TEMPLATES, BUILDING_TYPES } from "./building-templates";
import { defaultSiteSettings } from "./new-site-settings";

describe("building templates for new sites", () => {
  it("gives each kind of building its usual hours", () => {
    const sg = defaultSiteSettings("SG");
    expect(applyBuildingTemplate(sg, "office").hours).toEqual({ days: ["monday", "tuesday", "wednesday", "thursday", "friday"], from: "08:00", to: "18:00" });
    expect(applyBuildingTemplate(sg, "retail").hours).toMatchObject({ days: expect.arrayContaining(["saturday", "sunday"]), from: "10:00", to: "22:00" });
    expect(applyBuildingTemplate(sg, "warehouse").hours).toEqual({ days: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday"], from: "07:00", to: "19:00" });
    expect(applyBuildingTemplate(sg, "estate").hours).toEqual({ days: expect.arrayContaining(["sunday"]), from: "19:00", to: "07:00", meaning: "lights_on" });
    expect(applyBuildingTemplate(sg, "home").hours).toBeNull();
  });

  it("follows a Malaysian state's own working week, and leaves a Malaysian home's price for its own rate", () => {
    // Kelantan works Sunday to Thursday.
    const kelantan = defaultSiteSettings("MY", "KTN");
    const office = applyBuildingTemplate(kelantan, "office");
    expect(office.hours?.days).toEqual(expect.arrayContaining(["sunday"]));
    expect(office.hours?.days).not.toContain("friday");
    expect(office.price).not.toBeNull();
    expect(applyBuildingTemplate(kelantan, "home").price).toBeNull();
    expect(applyBuildingTemplate(defaultSiteSettings("SG"), "home").price).not.toBeNull();
  });

  it("has notes saying the building type and what to look at first, for every kind", () => {
    for (const type of BUILDING_TYPES) {
      expect(BUILDING_TEMPLATES[type].notes).toMatch(/^Building type: /u);
      expect(BUILDING_TEMPLATES[type].notes).toContain("What to look at first");
    }
  });
});
