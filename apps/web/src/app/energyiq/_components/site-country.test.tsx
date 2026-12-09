/** @vitest-environment happy-dom */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configApi } from "../../../lib/config-api";
import { ElectricityRateEditor } from "./electricity-rate-editor";
import { SiteCountry } from "./site-country";

let root: Root | undefined;
let host: HTMLDivElement;
const mount = async (element: React.ReactElement) => {
  vi.stubGlobal("React", React); globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div"); document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(element));
};
const button = (text: string) => [...host.querySelectorAll("button")].find(item => item.textContent === text);
const click = async (element: Element | undefined) => { expect(element).toBeTruthy(); await act(async () => (element as HTMLElement).click()); };
const choose = async (select: HTMLSelectElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
};
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; host?.remove(); vi.restoreAllMocks(); });

describe("site country", () => {
  it("shows an older site with no country as Singapore, with no way to change it for non-admins", async () => {
    await mount(<SiteCountry projectId="elite" canChange={false} onChanged={() => undefined} />);
    expect(host.textContent).toContain("Singapore");
    expect(host.textContent).toContain("S$");
    expect(button("Change country")).toBeUndefined();
  });

  it("lets an admin move a site to a Malaysian state, and asks for the state first", async () => {
    const save = vi.spyOn(configApi, "setEnergyAdminProjectRegion").mockResolvedValue({ region: { country: "MY", state: "PNG" } });
    const changed = vi.fn();
    await mount(<SiteCountry projectId="elite" canChange onChanged={changed} />);
    await click(button("Change country"));
    await act(async () => (host.querySelector('input[value="MY"]') as HTMLInputElement).click());
    await click(button("Save country"));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Choose the state.");
    expect(save).not.toHaveBeenCalled();

    await choose(host.querySelector("select")!, "PNG");
    await click(button("Save country"));
    expect(save).toHaveBeenCalledWith("elite", { country: "MY", state: "PNG" });
    expect(changed).toHaveBeenCalledWith("Site set to Malaysia.");
    expect(button("Change country")).toBeTruthy();
  });

  it("says so when the change could not be saved", async () => {
    vi.spyOn(configApi, "setEnergyAdminProjectRegion").mockRejectedValue(new Error("ADMIN_REQUIRED"));
    const changed = vi.fn();
    await mount(<SiteCountry projectId="elite" region={{ country: "MY", state: "SGR" }} canChange onChanged={changed} />);
    expect(host.textContent).toContain("Malaysia · Selangor");
    await click(button("Change country"));
    await act(async () => (host.querySelector('input[value="SG"]') as HTMLInputElement).click());
    await click(button("Save country"));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Could not change the country. Try again.");
    expect(changed).not.toHaveBeenCalled();
  });
});

describe("tariff on the bill", () => {
  it("fills a Malaysian site's first rate from the TNB plan and saves it in ringgit", async () => {
    const publish = vi.spyOn(configApi, "publishEnergyTariffSchedule").mockResolvedValue({} as never);
    const saved = vi.fn();
    await mount(<ElectricityRateEditor projectId="elite" timezone="Asia/Kuala_Lumpur" region={{ country: "MY", state: "PNG" }} scopeOptions={[]} onSaved={saved} onCancel={() => undefined} />);
    const plan = host.querySelector("select") as HTMLSelectElement;
    expect([...plan.options].map(option => option.textContent)).toEqual([
      "TNB Low voltage – General", "TNB Low voltage – Time of Use", "TNB Medium voltage – General", "TNB Medium voltage – Time of Use", "My own price",
    ]);
    expect(plan.value).toBe("custom");
    await choose(plan, "my-tnb-lv-general");
    const price = [...host.querySelectorAll('input[type="number"]')].map(input => (input as HTMLInputElement).value);
    expect(price).toContain("0.5435");
    expect(host.textContent).toContain("MYR");
    const start = host.querySelector('input[type="date"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(start, "2026-01-01");
      start.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(button("Save rate"));
    expect(publish).toHaveBeenCalledWith("elite", { entries: [expect.objectContaining({ currency: "MYR", ratePerKwh: 0.5435, plan: expect.objectContaining({ id: "my-tnb-lv-general" }) })] });
    expect(saved).toHaveBeenCalled();
  });
});
