require("dotenv").config();
const express = require("express");
const axios = require("axios");

const app = express();
app.use(express.json({ limit: "2mb" }));

// ---- Health
app.get("/health", (req, res) => res.json({ ok: true, service: "dakaramerica-qbo" }));

// ---- Intuit "App URLs" targets
app.get("/qbo/launch", (req, res) => res.send("✅ QuickBooks connected (launch)."));
app.get("/qbo/disconnect", (req, res) => res.send("🔌 QuickBooks disconnected."));

// ---- Simple in-memory token store (OK pour test). Remplace par DB/secret store plus tard.
let TOKEN = {
  access_token: null,
  refresh_token: null,
  realmId: null,
  expires_at: null
};

function requireEnv(name) {
  if (!process.env[name]) throw new Error(`Missing env: ${name}`);
}

function base64(str) {
  return Buffer.from(str).toString("base64");
}

// ---- OAuth: connect
app.get("/oauth/connect", (req, res) => {
  requireEnv("QB_CLIENT_ID");
  requireEnv("QB_REDIRECT_URI");

  const scope = encodeURIComponent("com.intuit.quickbooks.accounting");
  const redirectUri = encodeURIComponent(process.env.QB_REDIRECT_URI);

  const url =
    `https://appcenter.intuit.com/connect/oauth2?` +
    `client_id=${encodeURIComponent(process.env.QB_CLIENT_ID)}` +
    `&response_type=code` +
    `&scope=${scope}` +
    `&redirect_uri=${redirectUri}` +
    `&state=${encodeURIComponent("dakaramerica")}`;

  res.redirect(url);
});

// ---- OAuth: callback
app.get("/oauth/callback", async (req, res) => {
  try {
    requireEnv("QB_CLIENT_ID");
    requireEnv("QB_CLIENT_SECRET");
    requireEnv("QB_REDIRECT_URI");

    const code = req.query.code;
    const realmId = req.query.realmId;

    if (!code) return res.status(400).send("Missing code");
    if (!realmId) return res.status(400).send("Missing realmId");

    const tokenUrl = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";

    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code: code,
      redirect_uri: process.env.QB_REDIRECT_URI
    });

    const auth = base64(`${process.env.QB_CLIENT_ID}:${process.env.QB_CLIENT_SECRET}`);

    const tokenRes = await axios.post(tokenUrl, body.toString(), {
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/x-www-form-urlencoded"
      }
    });

    const data = tokenRes.data;

    TOKEN.access_token = data.access_token;
    TOKEN.refresh_token = data.refresh_token;
    TOKEN.realmId = realmId;
    TOKEN.expires_at = Date.now() + (data.expires_in * 1000);

    res.redirect("/qbo/launch");
  } catch (err) {
    const msg = err?.response?.data || err.message;
    console.error("OAuth callback error:", msg);
    res.status(500).send(`OAuth callback error: ${JSON.stringify(msg)}`);
  }
});

// ---- Refresh token
async function refreshAccessTokenIfNeeded() {
  requireEnv("QB_CLIENT_ID");
  requireEnv("QB_CLIENT_SECRET");

  if (!TOKEN.refresh_token) throw new Error("No refresh token stored. Run /oauth/connect first.");

  const stillValid = TOKEN.access_token && TOKEN.expires_at && (Date.now() < TOKEN.expires_at - 60_000);
  if (stillValid) return TOKEN.access_token;

  const tokenUrl = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: TOKEN.refresh_token
  });

  const auth = base64(`${process.env.QB_CLIENT_ID}:${process.env.QB_CLIENT_SECRET}`);

  const tokenRes = await axios.post(tokenUrl, body.toString(), {
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded"
    }
  });

  const data = tokenRes.data;
  TOKEN.access_token = data.access_token;
  TOKEN.refresh_token = data.refresh_token || TOKEN.refresh_token;
  TOKEN.expires_at = Date.now() + (data.expires_in * 1000);

  return TOKEN.access_token;
}

// ---- QBO Helpers
function qboBaseUrl() {
  if (!TOKEN.realmId) throw new Error("Missing realmId. Connect QuickBooks first.");
  return `https://quickbooks.api.intuit.com/v3/company/${TOKEN.realmId}`;
}
function qboHeaders(accessToken) {
  return {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    Accept: "application/json"
  };
}

// ---- Find item by name (created manually in QBO UI)
async function findItemByName(accessToken, itemName) {
  const query = `select * from Item where Name = '${itemName.replace("'", "\\'")}' maxresults 1`;
  const url = `${qboBaseUrl()}/query?query=${encodeURIComponent(query)}&minorversion=75`;
  const res = await axios.get(url, { headers: qboHeaders(accessToken) });
  const items = res.data?.QueryResponse?.Item || [];
  return items.length ? items[0] : null;
}

// ---- Find customer by email
async function findCustomerByEmail(accessToken, email) {
  if (!email) return null;
  const query = `select * from Customer where PrimaryEmailAddr.Address = '${email.replace("'", "\\'")}' maxresults 1`;
  const url = `${qboBaseUrl()}/query?query=${encodeURIComponent(query)}&minorversion=75`;
  const res = await axios.get(url, { headers: qboHeaders(accessToken) });
  const customers = res.data?.QueryResponse?.Customer || [];
  return customers.length ? customers[0] : null;
}

// ---- Create customer
async function createCustomer(accessToken, { displayName, email }) {
  const payload = { DisplayName: displayName || email || "Customer" };
  if (email) payload.PrimaryEmailAddr = { Address: email };
  const url = `${qboBaseUrl()}/customer?minorversion=75`;
  const res = await axios.post(url, payload, { headers: qboHeaders(accessToken) });
  return res.data?.Customer;
}

// ---- Create invoice (1 ligne)
async function createInvoice(accessToken, { customerId, itemId, amount, lane, shipmentId }) {
  const payload = {
    CustomerRef: { value: String(customerId) },
    PrivateNote: `Lane: ${lane || "NA → Dakar"} | Shipment: ${shipmentId || "-"}`,
    Line: [
      {
        Amount: Number(amount),
        DetailType: "SalesItemLineDetail",
        Description: "Vehicle Export Infrastructure Coordination — North America → Dakar",
        SalesItemLineDetail: {
          ItemRef: { value: String(itemId) },
          Qty: 1,
          UnitPrice: Number(amount)
        }
      }
    ]
  };

  const url = `${qboBaseUrl()}/invoice?minorversion=75`;
  const res = await axios.post(url, payload, { headers: qboHeaders(accessToken) });
  return res.data?.Invoice;
}

// ---- Airtable webhook: create invoice
app.post("/webhook/invoice", async (req, res) => {
  try {
    const record = req.body;

    const amount = Number(record?.suggestedPrice);
    if (!amount || amount <= 0) return res.status(400).json({ error: "suggestedPrice must be > 0" });

    const accessToken = await refreshAccessTokenIfNeeded();

    // Customer
    const foundCustomer = await findCustomerByEmail(accessToken, record.clientEmail);
    const customer = foundCustomer || await createCustomer(accessToken, {
      displayName: record.clientName || record.clientEmail || `Customer ${Date.now()}`,
      email: record.clientEmail
    });

    // Item (must exist in QBO UI)
    const itemName = "Vehicle Export Infrastructure Coordination";
    const item = await findItemByName(accessToken, itemName);
    if (!item?.Id) {
      return res.status(400).json({ error: `Item not found in QuickBooks: "${itemName}". Create it in QBO UI first.` });
    }

    // Invoice
    const invoice = await createInvoice(accessToken, {
      customerId: customer.Id,
      itemId: item.Id,
      amount,
      lane: record.lane,
      shipmentId: record.shipmentId
    });

    res.json({ ok: true, invoiceId: invoice.Id, docNumber: invoice.DocNumber });
  } catch (err) {
    const msg = err?.response?.data || err.message;
    console.error("Webhook invoice error:", msg);
    res.status(500).json({ error: msg });
  }
});

const port = process.env.PORT || 3001;
app.listen(port, () => console.log(`Server listening on ${port}`));
