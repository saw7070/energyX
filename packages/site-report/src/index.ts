/**
 * The site energy report, shared by the web app and the API: the wording, the pure model that turns readings into a
 * `SiteReport`, and the helpers around it. Everything here is plain TypeScript — no React, no DOM, no fetching — so
 * the server can build a report on a schedule and the browser can build the same one from the same readings.
 *
 * The React documents are deliberately NOT re-exported here, so importing the model never pulls react-dom/server into a
 * browser bundle. Import them from "@datafoundry/site-report/site-report-document" and
 * "@datafoundry/site-report/management-review-document" and "@datafoundry/site-report/energy-review-document" instead.
 */
export * from "./locale.js";
export * from "./analysis-types.js";
export * from "./analysis-messages.js";
export * from "./analysis-model.js";
export * from "./analysis-scope.js";
export * from "./meter-groups.js";
export * from "./group-insights.js";
export * from "./meters-in-use.js";
export * from "./always-on-by-design.js";
export * from "./daytime-use.js";
export * from "./before-after.js";
export * from "./before-after-messages.js";
export * from "./verified-savings.js";
export * from "./verified-savings-messages.js";
export * from "./report-style.js";
export * from "./report-period.js";
export * from "./site-report-snapshot.js";
export * from "./site-report-messages.js";
export * from "./site-report-model-messages.js";
export * from "./site-report-model.js";
export * from "./management-review-messages.js";
export * from "./management-review.js";
export * from "./energy-review-messages.js";
export * from "./energy-review.js";
export * from "./site-report-styles.js";
export * from "./standout-days.js";
export * from "./standout-messages.js";
export * from "./standout-report.js";
export * from "./wrap-label.js";
export * from "./sample-site.js";
