/**
 * The words for a change's verified saving (verified-savings.ts), in every language: a short status, the one line a
 * list shows, the plain summary, the notes under it and how the figure is worked out. The Savings page and the
 * advisor both use these, so they say the same thing in the same words. Written for building managers:
 * short, specific, and "range" rather than any statistics word.
 */
import { shortDate } from "./analysis-model.js";
import { defineMessages, translatorFor, type EnergyIqLocale } from "./locale.js";
import { moneyText } from "./site-report-model.js";
import { SAVINGS_BASELINE_DAYS, SAVINGS_MIN_BASELINE_DAYS, SAVINGS_MIN_DAYS_AFTER, type VerifiedSavingReport, type VerifiedSavingStatus } from "./verified-savings.js";

export const verifiedSavingMessages = defineMessages({
  "status.saving": "Saving confirmed",
  "status.increase": "Use went up",
  "status.unclear": "Too early to tell",
  "status.too_early": "Too early to tell",
  "status.no_baseline": "Not enough readings",
  "status.upcoming": "Not started yet",
  "line.saving": "Saved {kwh} since {date}",
  "line.savingCost": "Saved {kwh} ({cost}) since {date}",
  "line.increase": "{kwh} more than expected since {date}",
  "line.unclear": "No clear change yet ({days} days counted)",
  "line.too_early": "{days} of {min} days counted",
  "line.no_baseline": "Too few readings before the change",
  "line.noMeters": "Its meters are no longer on the site",
  "line.upcoming": "Counting starts after {date}",
  "what.site": "the site",
  "what.meter": "{name}",
  "what.meters": "the {count} meters it affects",
  "summary.saving": "Since {date}, this change has saved about {kwh}{extras}. That is about {pct}% of what {what} would otherwise have used. Allowing for normal day-to-day ups and downs, the saving is between {low} and {high}.",
  "summary.increase": "Since {date}, {what} used about {kwh} more than expected{extras}, about {pct}% more. Even allowing for normal day-to-day ups and downs, that is between {low} and {high} more. Check that the change is working as planned.",
  "summary.unclearLess": "Too early to tell. Since {date}, {what} used about {pct}% less than expected ({kwh}), but that is still within their normal day-to-day ups and downs: anywhere from {more} more to {less} less. It gets clearer as more days come in.",
  "summary.unclearMore": "Too early to tell. Since {date}, {what} used about {pct}% more than expected ({kwh}), but that is still within their normal day-to-day ups and downs: anywhere from {more} more to {less} less. It gets clearer as more days come in.",
  "summary.unclearSame": "Too early to tell. Since {date}, {what} used about what was expected: anywhere from {more} more to {less} less, within their normal day-to-day ups and downs.",
  "summary.too_early.none": "Too early to tell. We need at least {min} full days of readings after the change; there are none yet.",
  "summary.too_early.one": "Too early to tell. We need at least {min} full days of readings after the change; so far there is 1.",
  "summary.too_early.other": "Too early to tell. We need at least {min} full days of readings after the change; so far there are {days}.",
  "summary.no_baseline": "We can't work out a saving: only {days} of the {window} days before the change have full readings, and we need at least {min}.",
  "summary.noMeters": "We can't work out a saving: none of the meters this change lists are on the site any more. Edit the change to pick its meters again.",
  "summary.upcoming": "This change starts on {date}. Savings are counted from the day after, once its readings are in.",
  "extras": " ({parts})",
  "co2.t": "{value} t CO₂",
  "co2.kg": "{value} kg CO₂",
  "note.leftOutBoth": "Left out because readings were missing: {before} before the change and {after} since.",
  "note.leftOutBefore": "Left out because readings were missing: {before} before the change.",
  "note.leftOutAfter": "Left out because readings were missing: {after} since the change.",
  "days.one": "1 day",
  "days.other": "{count} days",
  "note.unmatched.one": "1 day since the change is left out: no day of the same kind in the {window} days before it.",
  "note.unmatched.other": "{count} days since the change are left out: no day of the same kind in the {window} days before it.",
  "note.capped": "Only the first year after the change is counted, up to {date}.",
  "note.saved": "The readings from before the change are no longer kept, so this uses the usual use worked out from them earlier.",
  "note.missingMeters.one": "1 meter this change lists is no longer on the site and is left out.",
  "note.missingMeters.other": "{count} meters this change lists are no longer on the site and are left out.",
  "note.expected": "You expected about {expected} a month. So far it is saving about {actual} a month.",
  "note.expectedUnclear": "You expected about {expected} a month. So far it looks like about {actual} a month, but it is too early to be sure.",
  "note.overlap.one": "This change shares meters with “{names}”. Their savings overlap, so don't add them together.",
  "note.overlap.other": "This change shares meters with {names}. Their savings overlap, so don't add them together.",
  "method": "We take the {window} days before the change ({from} to {to}) and learn the usual use of {what} on weekdays, on Saturdays, and on Sundays and public holidays, hour by hour. For each full day since, we work out the use to expect without the change, from the kind of day it was, and compare that with the use measured. Days with missing readings are left out, and so is the day of the change. The range comes from how much use moved from day to day before the change.",
  "method.money": "Money is at the site's electricity rate.",
  "method.moneyTou": "Money is at the site's electricity rate, peak and off-peak.",
  "method.moneyTax": "Money is at the site's electricity rate, including {tax}.",
  "method.moneyTouTax": "Money is at the site's electricity rate, peak and off-peak, including {tax}.",
  "method.carbon": "Carbon is at {factor} kg CO₂ per kWh.",
}, {
  "zh-Hans": {
    "status.saving": "已证实节省",
    "status.increase": "用电增加",
    "status.unclear": "现在下结论还太早",
    "status.too_early": "现在下结论还太早",
    "status.no_baseline": "数据不足",
    "status.upcoming": "尚未开始",
    "line.saving": "自{date}起节省 {kwh}",
    "line.savingCost": "自{date}起节省 {kwh}（{cost}）",
    "line.increase": "自{date}起比预期多用 {kwh}",
    "line.unclear": "暂未看到明显变化（已计 {days} 天）",
    "line.too_early": "已计 {days} 天，需要 {min} 天",
    "line.no_baseline": "改动前的数据太少",
    "line.noMeters": "它的电表已不在站点中",
    "line.upcoming": "{date}之后开始计算",
    "what.site": "整个站点",
    "what.meter": "{name}",
    "what.meters": "受影响的 {count} 个电表",
    "summary.saving": "自{date}起，这项改动约节省了 {kwh}{extras}。这相当于{what}原本用电的约 {pct}%。考虑到日常的正常波动，节省量在 {low} 到 {high} 之间。",
    "summary.increase": "自{date}起，{what}比预期多用了约 {kwh}{extras}，约多 {pct}%。即使考虑到日常的正常波动，也多用了 {low} 到 {high}。请检查改动是否按计划运作。",
    "summary.unclearLess": "现在下结论还太早。自{date}起，{what}比预期少用约 {pct}%（{kwh}），但这仍在日常的正常波动之内：实际可能多用 {more}，也可能少用 {less}。天数越多，结果越清楚。",
    "summary.unclearMore": "现在下结论还太早。自{date}起，{what}比预期多用约 {pct}%（{kwh}），但这仍在日常的正常波动之内：实际可能多用 {more}，也可能少用 {less}。天数越多，结果越清楚。",
    "summary.unclearSame": "现在下结论还太早。自{date}起，{what}的用电与预期差不多：在日常的正常波动之内，可能多用 {more}，也可能少用 {less}。",
    "summary.too_early.none": "现在下结论还太早。改动后至少需要 {min} 个完整日的数据，目前还没有。",
    "summary.too_early.one": "现在下结论还太早。改动后至少需要 {min} 个完整日的数据，目前有 1 个。",
    "summary.too_early.other": "现在下结论还太早。改动后至少需要 {min} 个完整日的数据，目前有 {days} 个。",
    "summary.no_baseline": "无法计算节省量：改动前 {window} 天中只有 {days} 天有完整数据，至少需要 {min} 天。",
    "summary.noMeters": "无法计算节省量：这项改动所列的电表都已不在站点中。请编辑改动，重新选择电表。",
    "summary.upcoming": "这项改动于{date}开始。从第二天起、有数据后开始计算节省量。",
    "extras": "（{parts}）",
    "co2.t": "{value} 吨二氧化碳",
    "co2.kg": "{value} 千克二氧化碳",
    "note.leftOutBoth": "因数据缺失而未计入：改动前 {before}，改动后 {after}。",
    "note.leftOutBefore": "因数据缺失而未计入：改动前 {before}。",
    "note.leftOutAfter": "因数据缺失而未计入：改动后 {after}。",
    "days.one": "1 天",
    "days.other": "{count} 天",
    "note.unmatched.one": "改动后有 1 天未计入：改动前 {window} 天内没有同类日子。",
    "note.unmatched.other": "改动后有 {count} 天未计入：改动前 {window} 天内没有同类日子。",
    "note.capped": "只计算改动后的第一年，至{date}为止。",
    "note.saved": "改动前的数据已不再保留，因此这里使用之前根据这些数据算出的平常用电。",
    "note.missingMeters.one": "这项改动所列的 1 个电表已不在站点中，未计入。",
    "note.missingMeters.other": "这项改动所列的 {count} 个电表已不在站点中，未计入。",
    "note.expected": "您预计每月节省约 {expected}。目前每月约节省 {actual}。",
    "note.expectedUnclear": "您预计每月节省约 {expected}。目前看来每月约节省 {actual}，但现在下结论还太早。",
    "note.overlap.one": "这项改动与“{names}”共用电表。两者的节省量有重叠，请不要相加。",
    "note.overlap.other": "这项改动与 {names} 共用电表。它们的节省量有重叠，请不要相加。",
    "method": "我们取改动前的 {window} 天（{from}至{to}），按小时了解{what}在工作日、星期六以及星期日和公共假期的平常用电。对改动后的每个完整日，按当天属于哪类日子，算出没有这项改动时会用多少电，再与实际用电比较。数据缺失的日子不计入，改动当天也不计入。范围来自改动前每天用电的起伏程度。",
    "method.money": "金额按站点的电价计算。",
    "method.moneyTou": "金额按站点的电价计算，分高峰和非高峰。",
    "method.moneyTax": "金额按站点的电价计算，含{tax}。",
    "method.moneyTouTax": "金额按站点的电价计算，分高峰和非高峰，含{tax}。",
    "method.carbon": "碳排放按每度电 {factor} 千克二氧化碳计算。",
  },
  ms: {
    "status.saving": "Penjimatan disahkan",
    "status.increase": "Penggunaan meningkat",
    "status.unclear": "Terlalu awal untuk dipastikan",
    "status.too_early": "Terlalu awal untuk dipastikan",
    "status.no_baseline": "Bacaan tidak mencukupi",
    "status.upcoming": "Belum bermula",
    "line.saving": "Jimat {kwh} sejak {date}",
    "line.savingCost": "Jimat {kwh} ({cost}) sejak {date}",
    "line.increase": "{kwh} lebih daripada dijangka sejak {date}",
    "line.unclear": "Belum ada perubahan jelas ({days} hari dikira)",
    "line.too_early": "{days} daripada {min} hari dikira",
    "line.no_baseline": "Terlalu sedikit bacaan sebelum perubahan",
    "line.noMeters": "Meternya tiada lagi di tapak",
    "line.upcoming": "Pengiraan bermula selepas {date}",
    "what.site": "tapak ini",
    "what.meter": "{name}",
    "what.meters": "{count} meter yang terlibat",
    "summary.saving": "Sejak {date}, perubahan ini telah menjimatkan kira-kira {kwh}{extras}. Itu kira-kira {pct}% daripada apa yang akan digunakan oleh {what} tanpanya. Dengan mengambil kira turun naik harian yang biasa, penjimatan ialah antara {low} dan {high}.",
    "summary.increase": "Sejak {date}, {what} menggunakan kira-kira {kwh} lebih daripada dijangka{extras}, kira-kira {pct}% lebih. Walaupun dengan mengambil kira turun naik harian yang biasa, itu antara {low} dan {high} lebih. Semak sama ada perubahan berfungsi seperti dirancang.",
    "summary.unclearLess": "Terlalu awal untuk dipastikan. Sejak {date}, {what} menggunakan kira-kira {pct}% kurang daripada dijangka ({kwh}), tetapi itu masih dalam turun naik harian yang biasa: antara {more} lebih hingga {less} kurang. Ia akan lebih jelas apabila lebih banyak hari masuk.",
    "summary.unclearMore": "Terlalu awal untuk dipastikan. Sejak {date}, {what} menggunakan kira-kira {pct}% lebih daripada dijangka ({kwh}), tetapi itu masih dalam turun naik harian yang biasa: antara {more} lebih hingga {less} kurang. Ia akan lebih jelas apabila lebih banyak hari masuk.",
    "summary.unclearSame": "Terlalu awal untuk dipastikan. Sejak {date}, {what} menggunakan lebih kurang seperti dijangka: antara {more} lebih hingga {less} kurang, dalam turun naik harian yang biasa.",
    "summary.too_early.none": "Terlalu awal untuk dipastikan. Kami perlukan sekurang-kurangnya {min} hari penuh bacaan selepas perubahan; belum ada lagi.",
    "summary.too_early.one": "Terlalu awal untuk dipastikan. Kami perlukan sekurang-kurangnya {min} hari penuh bacaan selepas perubahan; setakat ini ada 1.",
    "summary.too_early.other": "Terlalu awal untuk dipastikan. Kami perlukan sekurang-kurangnya {min} hari penuh bacaan selepas perubahan; setakat ini ada {days}.",
    "summary.no_baseline": "Kami tidak dapat mengira penjimatan: hanya {days} daripada {window} hari sebelum perubahan mempunyai bacaan penuh, dan kami perlukan sekurang-kurangnya {min}.",
    "summary.noMeters": "Kami tidak dapat mengira penjimatan: tiada satu pun meter yang disenaraikan untuk perubahan ini masih di tapak. Sunting perubahan untuk memilih meternya semula.",
    "summary.upcoming": "Perubahan ini bermula pada {date}. Penjimatan dikira mulai hari berikutnya, setelah bacaannya masuk.",
    "extras": " ({parts})",
    "co2.t": "{value} t CO₂",
    "co2.kg": "{value} kg CO₂",
    "note.leftOutBoth": "Tidak dikira kerana bacaan tiada: {before} sebelum perubahan dan {after} sejak itu.",
    "note.leftOutBefore": "Tidak dikira kerana bacaan tiada: {before} sebelum perubahan.",
    "note.leftOutAfter": "Tidak dikira kerana bacaan tiada: {after} sejak perubahan.",
    "days.one": "1 hari",
    "days.other": "{count} hari",
    "note.unmatched.one": "1 hari sejak perubahan tidak dikira: tiada hari jenis yang sama dalam {window} hari sebelumnya.",
    "note.unmatched.other": "{count} hari sejak perubahan tidak dikira: tiada hari jenis yang sama dalam {window} hari sebelumnya.",
    "note.capped": "Hanya tahun pertama selepas perubahan dikira, hingga {date}.",
    "note.saved": "Bacaan sebelum perubahan tidak lagi disimpan, jadi ini menggunakan penggunaan biasa yang dikira daripadanya sebelum ini.",
    "note.missingMeters.one": "1 meter yang disenaraikan untuk perubahan ini tiada lagi di tapak dan tidak dikira.",
    "note.missingMeters.other": "{count} meter yang disenaraikan untuk perubahan ini tiada lagi di tapak dan tidak dikira.",
    "note.expected": "Anda menjangka kira-kira {expected} sebulan. Setakat ini ia menjimatkan kira-kira {actual} sebulan.",
    "note.expectedUnclear": "Anda menjangka kira-kira {expected} sebulan. Setakat ini ia kelihatan kira-kira {actual} sebulan, tetapi masih terlalu awal untuk pasti.",
    "note.overlap.one": "Perubahan ini berkongsi meter dengan “{names}”. Penjimatan kedua-duanya bertindih, jadi jangan jumlahkan.",
    "note.overlap.other": "Perubahan ini berkongsi meter dengan {names}. Penjimatannya bertindih, jadi jangan jumlahkan.",
    "method": "Kami ambil {window} hari sebelum perubahan ({from} hingga {to}) dan pelajari penggunaan biasa {what} pada hari bekerja, hari Sabtu, serta hari Ahad dan cuti umum, jam demi jam. Bagi setiap hari penuh sejak itu, kami kira berapa yang akan digunakan tanpa perubahan, mengikut jenis hari, dan bandingkan dengan penggunaan sebenar. Hari yang bacaannya tiada tidak dikira, begitu juga hari perubahan itu sendiri. Julat datang daripada turun naik penggunaan harian sebelum perubahan.",
    "method.money": "Wang dikira pada kadar elektrik tapak.",
    "method.moneyTou": "Wang dikira pada kadar elektrik tapak, puncak dan luar puncak.",
    "method.moneyTax": "Wang dikira pada kadar elektrik tapak, termasuk {tax}.",
    "method.moneyTouTax": "Wang dikira pada kadar elektrik tapak, puncak dan luar puncak, termasuk {tax}.",
    "method.carbon": "Karbon dikira pada {factor} kg CO₂ setiap kWh.",
  },
});
export type VerifiedSavingMessageKey = keyof typeof verifiedSavingMessages.en;

// Numbers keep one format (1,234.5) in every language, as on the rest of EnergyIQ.
const grouped = (value: number, digits = 0) => value.toLocaleString("en-SG", { minimumFractionDigits: digits, maximumFractionDigits: digits });
/** "412 kWh", "6.4 kWh": whole kWh from 10, one decimal below. Always without a sign. */
export const verifiedSavingKwh = (value: number) => `${grouped(Math.abs(value), Math.abs(value) >= 10 ? 0 : 1)} kWh`;
/** Money without a sign: whole units from 100, cents below. */
export const verifiedSavingMoney = (value: number, currency: string) => moneyText(Math.abs(value), currency, Math.abs(value) >= 100 ? 0 : 2);
const pctText = (value: number) => grouped(Math.abs(value), Math.abs(value) < 10 ? 1 : 0);

export function verifiedSavingStatusLabel(status: VerifiedSavingStatus, locale: EnergyIqLocale = "en"): string {
  return translatorFor(verifiedSavingMessages, locale)(`status.${status}`);
}

/** Carbon without a sign: tonnes (two decimals) from 100 kg, otherwise kilograms. */
export function verifiedSavingCo2(kg: number, locale: EnergyIqLocale = "en"): string {
  const t = translatorFor(verifiedSavingMessages, locale);
  return Math.abs(kg) >= 100 ? t("co2.t", { value: grouped(Math.abs(kg) / 1000, 2) }) : t("co2.kg", { value: grouped(Math.abs(kg), 0) });
}

/** What was measured, inside a sentence: "the site", "Corridor lights", "the 6 meters it affects". */
function whatText(report: Pick<VerifiedSavingReport, "scope" | "meters">, locale: EnergyIqLocale): string {
  const t = translatorFor(verifiedSavingMessages, locale);
  if (report.scope === "site") return t("what.site");
  return report.meters.length === 1 ? t("what.meter", { name: report.meters[0]!.name }) : t("what.meters", { count: report.meters.length });
}

/** The one line a list shows: "Saved 412 kWh (S$128) since 1 Dec", or where the change stands. */
export function verifiedSavingLine(report: VerifiedSavingReport, locale: EnergyIqLocale = "en"): string {
  const t = translatorFor(verifiedSavingMessages, locale);
  const date = shortDate(report.changeDate, locale);
  const figures = report.figures;
  switch (report.status) {
    case "saving": return figures?.money ? t("line.savingCost", { kwh: verifiedSavingKwh(figures.savedKwh), cost: verifiedSavingMoney(figures.money.savedCost, figures.money.currency), date }) : t("line.saving", { kwh: verifiedSavingKwh(figures!.savedKwh), date });
    case "increase": return t("line.increase", { kwh: verifiedSavingKwh(figures!.savedKwh), date });
    case "unclear": return t("line.unclear", { days: report.after.days });
    case "too_early": return t("line.too_early", { days: report.after.days, min: SAVINGS_MIN_DAYS_AFTER });
    case "no_baseline": return report.scope === "meters" && !report.meterIds.length ? t("line.noMeters") : t("line.no_baseline");
    case "upcoming": return t("line.upcoming", { date });
  }
}

/** "(S$128, 0.17 t CO₂)" after a figure, or nothing without money or carbon. */
function extrasText(report: VerifiedSavingReport, locale: EnergyIqLocale): string {
  const t = translatorFor(verifiedSavingMessages, locale);
  const figures = report.figures;
  const parts = [
    ...(figures?.money ? [verifiedSavingMoney(figures.money.savedCost, figures.money.currency)] : []),
    ...(figures?.carbon && Math.abs(figures.carbon.savedKg) >= 0.5 ? [verifiedSavingCo2(figures.carbon.savedKg, locale)] : []),
  ];
  return parts.length ? t("extras", { parts: parts.join(", ") }) : "";
}

/** The plain summary: what the change has saved and how sure that is, or why there is no figure yet. */
export function verifiedSavingSummary(report: VerifiedSavingReport, locale: EnergyIqLocale = "en"): string {
  const t = translatorFor(verifiedSavingMessages, locale);
  const date = shortDate(report.changeDate, locale);
  const what = whatText(report, locale);
  const figures = report.figures;
  if (report.status === "upcoming") return t("summary.upcoming", { date });
  if (report.status === "no_baseline") return report.scope === "meters" && !report.meterIds.length ? t("summary.noMeters")
    : t("summary.no_baseline", { days: report.baseline?.days ?? 0, window: SAVINGS_BASELINE_DAYS, min: SAVINGS_MIN_BASELINE_DAYS });
  if (report.status === "too_early" || !figures) {
    const days = report.after.days;
    return t(days === 0 ? "summary.too_early.none" : days === 1 ? "summary.too_early.one" : "summary.too_early.other", { min: SAVINGS_MIN_DAYS_AFTER, days });
  }
  const pct = figures.savedPct == null ? "0" : pctText(figures.savedPct);
  if (report.status === "saving") return t("summary.saving", { date, kwh: verifiedSavingKwh(figures.savedKwh), extras: extrasText(report, locale), pct, what, low: verifiedSavingKwh(figures.lowKwh), high: verifiedSavingKwh(figures.highKwh) });
  if (report.status === "increase") return t("summary.increase", { date, kwh: verifiedSavingKwh(figures.savedKwh), extras: extrasText(report, locale), pct, what, low: verifiedSavingKwh(-figures.highKwh), high: verifiedSavingKwh(-figures.lowKwh) });
  // Unclear: the range runs from more use (its low end, below zero) to a saving (its high end).
  const range = { more: verifiedSavingKwh(Math.min(0, figures.lowKwh)), less: verifiedSavingKwh(Math.max(0, figures.highKwh)) };
  if (figures.savedPct == null || Math.abs(figures.savedPct) < 0.5) return t("summary.unclearSame", { date, what, ...range });
  return t(figures.savedKwh > 0 ? "summary.unclearLess" : "summary.unclearMore", { date, what, pct, kwh: verifiedSavingKwh(figures.savedKwh), ...range });
}

/** The smaller notes under the summary: days left out, the first-year limit, a kept baseline, overlaps, the expectation. */
export function verifiedSavingNotes(report: VerifiedSavingReport, locale: EnergyIqLocale = "en"): string[] {
  const t = translatorFor(verifiedSavingMessages, locale);
  const days = (count: number) => t(count === 1 ? "days.one" : "days.other", { count });
  const notes: string[] = [];
  const before = report.status === "no_baseline" || report.baseline?.source === "saved" ? 0 : report.baseline?.excludedDays ?? 0;
  const after = report.after.missingDays;
  if (before && after) notes.push(t("note.leftOutBoth", { before: days(before), after: days(after) }));
  else if (before) notes.push(t("note.leftOutBefore", { before: days(before) }));
  else if (after) notes.push(t("note.leftOutAfter", { after: days(after) }));
  if (report.after.unmatchedDays) notes.push(t(report.after.unmatchedDays === 1 ? "note.unmatched.one" : "note.unmatched.other", { count: report.after.unmatchedDays, window: SAVINGS_BASELINE_DAYS }));
  if (report.after.capped && report.after.to) notes.push(t("note.capped", { date: shortDate(report.after.to, locale) }));
  if (report.baseline?.source === "saved") notes.push(t("note.saved"));
  if (report.missingMeterIds.length && report.meterIds.length) notes.push(t(report.missingMeterIds.length === 1 ? "note.missingMeters.one" : "note.missingMeters.other", { count: report.missingMeterIds.length }));
  if (report.expectedKwhPerMonth && report.figures && report.after.days >= SAVINGS_MIN_DAYS_AFTER && (report.status === "saving" || report.status === "unclear")) {
    notes.push(t(report.status === "saving" ? "note.expected" : "note.expectedUnclear", { expected: verifiedSavingKwh(report.expectedKwhPerMonth), actual: verifiedSavingKwh(Math.max(0, report.figures.savedKwh) / report.after.days * 30) }));
  }
  if (report.overlaps.length) {
    const names = report.overlaps.map(item => item.title);
    notes.push(t(names.length === 1 ? "note.overlap.one" : "note.overlap.other", { names: names.length === 1 ? names[0]! : names.map(name => `“${name}”`).join(", ") }));
  }
  return notes;
}

/** How the figure is worked out, in a few plain sentences; empty before there is a baseline to describe. */
export function verifiedSavingMethod(report: VerifiedSavingReport, locale: EnergyIqLocale = "en"): string {
  const t = translatorFor(verifiedSavingMessages, locale);
  if (!report.baseline) return "";
  const parts = [t("method", { window: SAVINGS_BASELINE_DAYS, from: shortDate(report.baseline.from, locale), to: shortDate(report.baseline.to, locale), what: whatText(report, locale) })];
  const money = report.figures?.money;
  if (money) {
    const tax = money.taxIncluded && money.taxName ? money.taxName : null;
    parts.push(tax ? t(money.timeOfUse ? "method.moneyTouTax" : "method.moneyTax", { tax }) : t(money.timeOfUse ? "method.moneyTou" : "method.money"));
  }
  if (report.figures?.carbon) parts.push(t("method.carbon", { factor: report.figures.carbon.kgCo2ePerKwh.toFixed(3) }));
  return parts.join(" ");
}
