// netlify/functions/audit.js
// Runs a deterministic Klaviyo account audit using a customer-supplied PRIVATE API key.
// The key is used only for this request and is never stored or logged.

const KLAVIYO_REVISION = "2024-10-15";

async function kv(path, apiKey, method = "GET", body = null) {
  const opts = {
    method,
    headers: {
      Authorization: `Klaviyo-API-Key ${apiKey}`,
      revision: KLAVIYO_REVISION,
      accept: "application/json",
      "content-type": "application/json",
    },
  };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(`https://a.klaviyo.com${path}`, opts);
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Klaviyo ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.json();
}

// Find a metric ID by name
function findMetric(metrics, name) {
  const m = metrics.find(
    (x) => (x.attributes?.name || "").toLowerCase() === name.toLowerCase()
  );
  return m ? m.id : null;
}

exports.handler = async (event) => {
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Content-Type": "application/json",
  };

  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers, body: "" };
  }
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, headers, body: JSON.stringify({ error: "Method not allowed" }) };
  }

  let apiKey;
  try {
    apiKey = JSON.parse(event.body).apiKey?.trim();
  } catch {
    return { statusCode: 400, headers, body: JSON.stringify({ error: "Invalid request body" }) };
  }
  if (!apiKey || !apiKey.startsWith("pk_")) {
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ error: "Please enter a valid Klaviyo Private API Key (starts with pk_)." }),
    };
  }

  try {
    // ---- PULL DATA ----
    const [flowsRes, segmentsRes, metricsRes, catalogRes] = await Promise.all([
      kv("/api/flows/?fields[flow]=name,status,trigger_type", apiKey),
      kv("/api/segments/?fields[segment]=name", apiKey),
      kv("/api/metrics/?fields[metric]=name", apiKey),
      kv("/api/catalog-items/?page[size]=1", apiKey).catch(() => ({ data: [] })),
    ]);

    const flows = flowsRes.data || [];
    const segments = segmentsRes.data || [];
    const metrics = metricsRes.data || [];
    const catalogCount = (catalogRes.data || []).length;

    // ---- METRIC AGGREGATES (last 90 days) ----
    const end = new Date();
    const start = new Date();
    start.setDate(start.getDate() - 90);
    const iso = (d) => d.toISOString().split("T")[0] + "T00:00:00";

    const placedId = findMetric(metrics, "Placed Order");
    const checkoutId = findMetric(metrics, "Checkout Started") || findMetric(metrics, "Started Checkout");
    const cartId = findMetric(metrics, "Added to Cart");
    const viewedId = findMetric(metrics, "Viewed Product");

    async function aggregate(metricId, measurements) {
      if (!metricId) return null;
      try {
        const res = await kv("/api/metric-aggregates/", apiKey, "POST", {
          data: {
            type: "metric-aggregate",
            attributes: {
              metric_id: metricId,
              measurements,
              interval: "month",
              page_size: 500,
              filter: `greater-or-equal(datetime,${iso(start)}),less-than(datetime,${iso(end)})`,
            },
          },
        });
        return res.data?.attributes?.data?.[0]?.measurements || null;
      } catch {
        return null;
      }
    }

    const [placed, checkout, cart] = await Promise.all([
      aggregate(placedId, ["count", "sum_value"]),
      aggregate(checkoutId, ["count"]),
      aggregate(cartId, ["count"]),
    ]);

    const sum = (arr) => (arr ? arr.reduce((a, b) => a + (b || 0), 0) : 0);
    const orders = sum(placed?.count);
    const revenue = sum(placed?.sum_value);
    const checkouts = sum(checkout?.count);
    const carts = sum(cart?.count);
    const aov = orders ? revenue / orders : 0;
    const cartToCheckout = carts ? (checkouts / carts) * 100 : null;

    // ---- RUN CHECKS ----
    const liveFlows = flows.filter((f) => f.attributes?.status === "live");
    const flowNames = flows.map((f) => (f.attributes?.name || "").toLowerCase());
    const hasFlow = (kw) => flowNames.some((n) => kw.some((k) => n.includes(k)));
    const hasLiveFlow = (kw) =>
      liveFlows.some((f) => kw.some((k) => (f.attributes?.name || "").toLowerCase().includes(k)));

    const checks = [];
    const add = (area, label, status, detail) => checks.push({ area, label, status, detail });

    // Flow checks
    add("Flows", "Welcome Series", hasLiveFlow(["welcome"]) ? "pass" : hasFlow(["welcome"]) ? "warn" : "fail",
      hasLiveFlow(["welcome"]) ? "Live" : hasFlow(["welcome"]) ? "Exists but not live" : "Missing");
    add("Flows", "Abandoned Cart", hasLiveFlow(["abandoned cart", "cart abandon"]) ? "pass" : hasFlow(["abandoned cart", "cart"]) ? "warn" : "fail",
      hasLiveFlow(["abandoned cart", "cart abandon"]) ? "Live" : hasFlow(["cart"]) ? "Exists but not live" : "Missing");
    add("Flows", "Abandoned Checkout", hasLiveFlow(["checkout"]) ? "pass" : hasFlow(["checkout"]) ? "warn" : "fail",
      hasLiveFlow(["checkout"]) ? "Live" : hasFlow(["checkout"]) ? "Exists but not live" : "Missing");
    add("Flows", "Browse Abandonment", hasLiveFlow(["browse", "viewed product"]) ? "pass" : hasFlow(["browse", "viewed"]) ? "warn" : "fail",
      hasLiveFlow(["browse", "viewed product"]) ? "Live" : hasFlow(["browse", "viewed"]) ? "Exists but not live" : "Missing");
    add("Flows", "Post-Purchase", hasLiveFlow(["thank", "post purchase", "post-purchase"]) ? "pass" : hasFlow(["thank", "purchase"]) ? "warn" : "fail",
      hasLiveFlow(["thank", "post purchase"]) ? "Live" : hasFlow(["thank", "purchase"]) ? "Exists but not live" : "Missing");
    add("Flows", "Win-Back", hasLiveFlow(["win", "winback", "lapsed"]) ? "pass" : hasFlow(["win", "lapsed"]) ? "warn" : "fail",
      hasLiveFlow(["win", "winback", "lapsed"]) ? "Live" : hasFlow(["win", "lapsed"]) ? "Exists but not live" : "Missing");

    // Tracking / data checks
    add("Tracking", "Placed Order tracking", orders > 0 ? "pass" : "fail",
      orders > 0 ? `${orders} orders in 90 days` : "No orders tracked — check Shopify integration");
    add("Tracking", "Added to Cart tracking", carts > 0 ? "pass" : "warn",
      carts > 0 ? `${carts} events in 90 days` : "No cart events — onsite tracking may be off");
    add("Tracking", "Viewed Product tracking", viewedId ? "pass" : "warn",
      viewedId ? "Metric present" : "No Viewed Product metric found");
    add("Tracking", "Product catalogue synced", catalogCount > 0 ? "pass" : "fail",
      catalogCount > 0 ? "Catalogue synced" : "Catalogue empty — dynamic feeds won't work");

    // Performance checks
    if (cartToCheckout !== null) {
      add("Performance", "Cart-to-checkout rate",
        cartToCheckout >= 45 ? "pass" : cartToCheckout >= 30 ? "warn" : "fail",
        `${cartToCheckout.toFixed(1)}% (benchmark 45–55%)`);
    }
    add("Performance", "Average order value", aov > 0 ? "pass" : "warn",
      aov > 0 ? `${aov.toFixed(0)} per order (90 days)` : "No AOV data");

    // Segmentation checks
    const segCount = segments.length;
    const hasEngaged = segments.some((s) => /engag/i.test(s.attributes?.name || ""));
    const hasSunset = segments.some((s) => /sunset|unengaged|lapsed/i.test(s.attributes?.name || ""));
    add("Segments", "Engagement segments", hasEngaged ? "pass" : "fail",
      hasEngaged ? "Engaged segment found" : "No engaged segment — campaigns may go to full list");
    add("Segments", "Sunset / suppression segment", hasSunset ? "pass" : "warn",
      hasSunset ? "Suppression segment found" : "No sunset segment — deliverability risk");
    add("Segments", "Segment depth", segCount >= 8 ? "pass" : segCount >= 4 ? "warn" : "fail",
      `${segCount} segments built`);

    // ---- SCORE ----
    const weight = { pass: 1, warn: 0.5, fail: 0 };
    const score = Math.round(
      (checks.reduce((a, c) => a + weight[c.status], 0) / checks.length) * 100
    );

    const fails = checks.filter((c) => c.status === "fail");
    const warns = checks.filter((c) => c.status === "warn");

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        score,
        summary: {
          orders, revenue: Math.round(revenue), aov: Math.round(aov),
          cartToCheckout: cartToCheckout !== null ? +cartToCheckout.toFixed(1) : null,
          liveFlows: liveFlows.length, totalFlows: flows.length, segments: segCount,
          catalogueSynced: catalogCount > 0,
        },
        checks,
        priorities: [...fails, ...warns].slice(0, 8).map((c) => ({ label: c.label, detail: c.detail, status: c.status })),
      }),
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: err.message || "Audit failed. Check the API key has read access." }),
    };
  }
};
