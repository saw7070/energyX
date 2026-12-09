"use client";
import { useState } from "react";
import { configApi, type EnergyProjectRegionDto } from "../../../lib/config-api";
import { useMessages } from "./energyiq-locale";
import { newSiteMessages } from "./new-site-messages";
import { electricityRateMessages } from "./operating-policy-messages";
import { MALAYSIA_STATES, type CountryCode } from "./site-region";
import styles from "./project-configuration-view.module.css";

const COUNTRIES: CountryCode[] = ["SG", "MY"];

/**
 * Which country the site is in, which sets the currency, tax and published tariffs a new rate starts with.
 * Sites made before the country was asked for count as Singapore. Admins can change it.
 */
export function SiteCountry({ projectId, region, canChange, onChanged }: {
  projectId?: string; region?: EnergyProjectRegionDto; canChange: boolean; onChanged: (message: string) => void;
}) {
  const t = useMessages(electricityRateMessages);
  const site = useMessages(newSiteMessages);
  const country: CountryCode = region?.country ?? "SG";
  const [editing, setEditing] = useState(false);
  const [chosen, setChosen] = useState<CountryCode>(country);
  const [state, setState] = useState(region?.state ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const stateName = (code?: string) => MALAYSIA_STATES.find(([id]) => id === code)?.[1];

  const save = async () => {
    if (!projectId) return;
    if (chosen === "MY" && !state) { setError(t("country.needState")); return; }
    setBusy(true); setError("");
    try {
      await configApi.setEnergyAdminProjectRegion(projectId, chosen === "MY" ? { country: "MY", state } : { country: "SG" });
      setEditing(false);
      onChanged(t("country.saved", { country: site(`country.${chosen}`) }));
    } catch {
      setError(t("country.failed"));
    } finally {
      setBusy(false);
    }
  };

  if (!editing) {
    const place = [site(`country.${country}`), country === "MY" ? stateName(region?.state) : undefined].filter(Boolean).join(" · ");
    return <div className={styles.siteCountry}>
      <p><span>{t("country.label")}</span> <strong>{place}</strong> · {t(`country.summary.${country}`)}</p>
      {canChange && projectId && <button type="button" className={styles.edit} onClick={() => { setChosen(country); setState(region?.state ?? ""); setError(""); setEditing(true); }}>{t("country.change")}</button>}
    </div>;
  }
  return <fieldset className={styles.siteCountryEditor} disabled={busy}>
    <legend>{t("country.title")}</legend>
    <div className={styles.siteCountryChoices}>
      {COUNTRIES.map(code => <label key={code} className={chosen === code ? styles.siteCountryChosen : undefined}>
        <input type="radio" name="site-country" value={code} checked={chosen === code} onChange={() => { setChosen(code); setError(""); }} />
        <span><strong>{site(`country.${code}`)}</strong><small>{t(`country.summary.${code}`)}</small></span>
      </label>)}
    </div>
    {chosen === "MY" && <div className={styles.rateEditorGrid}>
      <label className={styles.siteCountryState}><span>{site("state")}</span>
        <select value={state} onChange={event => { setState(event.target.value); setError(""); }}>
          <option value="">{site("statePlaceholder")}</option>
          {MALAYSIA_STATES.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
        </select>
      </label>
    </div>}
    <p className={styles.editorIntro}>{t("country.keepsSaved")}</p>
    {error && <p role="alert" className={styles.editorError}>{error}</p>}
    <div className={styles.editorActions}>
      <button type="button" className={styles.secondaryAction} onClick={() => setEditing(false)}>{t("cancel")}</button>
      <button type="button" className={styles.primaryAction} onClick={() => void save()}>{busy ? t("saving") : t("country.save")}</button>
    </div>
  </fieldset>;
}
