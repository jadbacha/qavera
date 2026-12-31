// Order emails for QAVERA. Called by a Supabase Database Webhook on the
// orders table (events: Insert + Update).
//
//   New order                 -> confirmation to the customer + notice to QAVERA
//   status -> out_for_delivery -> "on its way" email (pickup orders: "ready for pickup")
//   status -> delivered        -> "delivered" email to the customer (with points earned)
//   Shop sales (source = 'store', from the POS) are ignored.
//   Card online orders: the new-order emails are sent once the payment
//   succeeds (payment_status -> paid), not when the unpaid order is created.
//
// Uses the same secrets as contact-notify:
//   RESEND_API_KEY, CONTACT_TO_EMAIL (QAVERA inbox), CONTACT_WEBHOOK_SECRET
// Optional: ORDERS_FROM_EMAIL (default "QAVERA <orders@qavera.qa>")
// Optional: WHATSAPP_ALERTS: WhatsApp alert for each new website order, sent
//   free through CallMeBot. Format "phone:apikey", several separated by commas,
//   e.g. "97455555555:1234567,97466666666:7654321".
// Optional: PUSHOVER_TOKEN + PUSHOVER_USER: phone alarm (Pushover app) for
//   each new website order. Emergency priority: it rings again every 30
//   seconds until someone taps Acknowledge in the app (stops after 3 hours).
//   PUSHOVER_USER can be a user key or a group key (several phones).
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.

type OrderItem = {
  product_name: string;
  variant_name: string;
  quantity: number;
  total_price: number;
  customization: { name: string; quantity: number }[] | null;
};

const SITE_URL = "https://qavera.qa";

const PAYMENT_LABELS: Record<string, string> = {
  cash_on_delivery: "Cash on Delivery",
  card_on_delivery: "Card on Delivery",
  fawran: "Fawran",
  card_online: "Card (paid online)",
};

// Fawran: paid in advance to the QAVERA business account.
const FAWRAN_DETAILS = "Corporate · Qavera Trading · CR 237335";
const isFawran = (order: Record<string, any>) => order.payment_method === "fawran";
const fawranText = (order: Record<string, any>) =>
  `Please send ${qar(order.total)} by Fawran to ${FAWRAN_DETAILS}, with ${order.order_number} in the note. We will prepare your order as soon as we receive it.`;

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[ch]!);
}

function qar(value: unknown): string {
  const amount = Number(value || 0);
  return `QAR ${Number.isInteger(amount) ? amount : amount.toFixed(2)}`;
}

// Delivery or pickup, with the chosen date and time slot.
const SLOT_LABELS: Record<string, string> = {
  "12:00-16:00": "12 PM – 4 PM",
  "18:00-23:00": "6 PM – 11 PM",
  "10:00-14:00": "10 AM – 2 PM",
  "16:00-21:00": "4 PM – 9 PM",
  "13:00-18:00": "1 PM – 6 PM",
};
// New orders pick one hour ("13:00"); label it like "1:00 PM".
for (let h = 0; h < 24; h++) SLOT_LABELS[`${String(h).padStart(2, "0")}:00`] = `${h % 12 || 12}:00 ${h < 12 ? "AM" : "PM"}`;
const SHOP_ADDRESS = "QAVERA shop, Zone 55, Street 162, Building 44";

const isPickup = (order: Record<string, any>) => order.fulfillment_type === "pickup";

function scheduleText(order: Record<string, any>): string {
  if (!order.scheduled_date) return "";
  const date = new Date(`${order.scheduled_date}T12:00:00Z`).toLocaleDateString("en-GB", {
    weekday: "long", day: "numeric", month: "long", timeZone: "UTC",
  });
  return `${date} · ${SLOT_LABELS[order.time_slot] || order.time_slot || ""}`.trim();
}

function paymentLabel(order: Record<string, any>): string {
  const label = PAYMENT_LABELS[order.payment_method] || order.payment_method;
  return isPickup(order) ? label.replace("delivery", "pickup").replace("Delivery", "Pickup") : label;
}

function firstName(fullName: string): string {
  return String(fullName || "").trim().split(/\s+/)[0] || "there";
}

async function loadItems(orderId: string): Promise<OrderItem[]> {
  const url = `${Deno.env.get("SUPABASE_URL")}/rest/v1/order_items` +
    `?order_id=eq.${orderId}&select=product_name,variant_name,quantity,total_price,customization&order=created_at`;
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

  // Items are saved in the same transaction as the order; retry once just in case.
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(url, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
    if (!response.ok) throw new Error(`Could not load order items: ${await response.text()}`);
    const items = await response.json();
    if (items.length || attempt === 1) return items;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  return [];
}

function itemsText(items: OrderItem[]): string {
  return items.map((item) => {
    const flavors = (item.customization || []).filter((f) => Number(f.quantity) > 0);
    return `- ${item.product_name} (${item.variant_name}) x${item.quantity}  ${qar(item.total_price)}` +
      (flavors.length
        ? "\n    CUSTOMIZED - flavours per box:\n" +
          flavors.map((f) => `      ${f.name}: ${f.quantity}`).join("\n")
        : "");
  }).join("\n");
}

function itemsHtml(items: OrderItem[]): string {
  return items.map((item) => {
    const flavors = (item.customization || [])
      .filter((f) => Number(f.quantity) > 0)
      .map((f) => `${escapeHtml(f.name)} × ${Number(f.quantity)}`)
      .join(", ");
    return `
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid #EBE0C4;">
          ${escapeHtml(item.product_name)} — ${escapeHtml(item.variant_name)} × ${Number(item.quantity)}
          ${flavors ? `<div style="color:#6B5F45;font-size:12px;margin-top:3px;">${flavors}</div>` : ""}
        </td>
        <td style="padding:10px 0;border-bottom:1px solid #EBE0C4;text-align:right;white-space:nowrap;">${qar(item.total_price)}</td>
      </tr>`;
  }).join("");
}

function row(label: string, value: string, strong = false): string {
  return `
    <tr>
      <td style="padding:6px 0;color:#6B5F45;">${label}</td>
      <td style="padding:6px 0;text-align:right;${strong ? "font-weight:600;color:#1A1713;" : ""}">${value}</td>
    </tr>`;
}

// Shared email layout in the site's colours.
function layout(label: string, title: string, bodyHtml: string): string {
  return `<!doctype html>
<html><body style="margin:0;padding:0;background:#F5EDD9;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F5EDD9;padding:32px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"
             style="max-width:560px;background:#FAF5EA;border:1px solid rgba(26,23,19,.12);font-family:Helvetica,Arial,sans-serif;font-size:14px;line-height:1.6;color:#1A1713;">
        <tr><td style="background:#0D0B08;padding:26px 32px;text-align:center;">
          <img src="https://www.qavera.qa/email-logo.png" width="220" height="49" alt="QAVERA" style="display:block;margin:0 auto;border:0;width:220px;height:auto;">
        </td></tr>
        <tr><td style="padding:34px 32px 10px;text-align:center;">
          <div style="color:#9A7A2E;font-size:11px;letter-spacing:.25em;text-transform:uppercase;">${label}</div>
          <h1 style="font-family:Georgia,serif;font-weight:400;font-size:28px;margin:10px 0 0;">${title}</h1>
        </td></tr>
        <tr><td style="padding:14px 32px 34px;">${bodyHtml}</td></tr>
        <tr><td style="padding:18px 32px;border-top:1px solid rgba(26,23,19,.12);text-align:center;color:#6B5F45;font-size:12px;">
          Questions? Just reply to this email.<br>
          <a href="${SITE_URL}" style="color:#9A7A2E;text-decoration:none;">qavera.qa</a>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
}

function orderSummaryHtml(order: Record<string, any>, items: OrderItem[]): string {
  return `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:18px;">
      ${itemsHtml(items)}
    </table>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:12px;">
      ${row("Subtotal", qar(order.subtotal))}
      ${Number(order.points_discount) > 0 ? row(`Points (${Number(order.points_used)})`, `− ${qar(order.points_discount)}`) : ""}
      ${Number(order.discount_amount) > 0 ? row(order.promo_code ? `Offer · ${escapeHtml(order.promo_code)}` : "Discount", `− ${qar(order.discount_amount)}`) : ""}
      ${isPickup(order) ? row("Pickup", "Free") : Number(order.delivery_waived) > 0
        ? row(`Delivery · free${order.promo_code ? ` (${escapeHtml(order.promo_code)})` : ""}`, `<s>${qar(order.delivery_waived)}</s> ${qar(0)}`)
        : row("Delivery", qar(order.delivery_fee))}
      ${row("Total", qar(order.total), true)}
      ${row("Payment", escapeHtml(paymentLabel(order)))}
    </table>
    <div style="margin-top:22px;padding:16px 18px;background:#F5EDD9;">
      ${scheduleText(order) ? `<div style="color:#9A7A2E;font-size:11px;letter-spacing:.2em;text-transform:uppercase;margin-bottom:6px;">${isPickup(order) ? "Pickup" : "Delivery"} date &amp; time</div>
      <div style="margin-bottom:14px;"><strong>${escapeHtml(scheduleText(order))}</strong></div>` : ""}
      ${order.is_gift ? `<div style="color:#9A7A2E;font-size:11px;letter-spacing:.2em;text-transform:uppercase;margin-bottom:6px;">Gift for</div>
      <div style="margin-bottom:14px;"><strong>${escapeHtml(order.gift_recipient_name)}</strong> · ${escapeHtml(order.gift_recipient_phone)}${order.gift_message ? `<div style="margin-top:6px;font-style:italic;">“${escapeHtml(order.gift_message)}”</div>` : ""}</div>` : ""}
      <div style="color:#9A7A2E;font-size:11px;letter-spacing:.2em;text-transform:uppercase;margin-bottom:6px;">${isPickup(order) ? "Pickup from" : "Delivery address"}</div>
      <div style="white-space:pre-line;">${isPickup(order) ? escapeHtml(SHOP_ADDRESS) : `${escapeHtml(order.delivery_area)}\n${escapeHtml(order.delivery_address)}`}</div>
      ${order.notes ? `<div style="margin-top:8px;color:#6B5F45;">Notes: ${escapeHtml(order.notes)}</div>` : ""}
    </div>`;
}

// WhatsApp alert to the QAVERA team (CallMeBot). A failure here is only
// logged, so it never stops the emails.
async function sendWhatsAppAlerts(text: string) {
  const recipients = (Deno.env.get("WHATSAPP_ALERTS") || "")
    .split(",")
    .map((entry) => entry.trim().split(":").map((part) => part.trim()))
    .filter(([phone, apikey]) => phone && apikey);
  for (const [phone, apikey] of recipients) {
    try {
      const url = "https://api.callmebot.com/whatsapp.php" +
        `?phone=${encodeURIComponent(phone.replace(/[^0-9]/g, ""))}` +
        `&text=${encodeURIComponent(text)}&apikey=${encodeURIComponent(apikey)}`;
      const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!response.ok) console.error(`WhatsApp alert to ...${phone.slice(-4)} failed: ${response.status}`);
    } catch (error) {
      console.error(`WhatsApp alert to ...${phone.slice(-4)} failed:`, error);
    }
  }
}

async function sendPushoverAlert(title: string, text: string) {
  const token = Deno.env.get("PUSHOVER_TOKEN");
  const user = Deno.env.get("PUSHOVER_USER");
  if (!token || !user) return;
  try {
    const response = await fetch("https://api.pushover.net/1/messages.json", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token,
        user,
        title: title.slice(0, 250),
        message: text.replace(/\*/g, "").slice(0, 1000),
        priority: 2,      // emergency: repeats until acknowledged
        retry: 30,        // every 30 seconds
        expire: 10800,    // for up to 3 hours
        sound: "persistent",
        url: `${SITE_URL}/admin.html`,
        url_title: "Open orders",
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) console.error(`Pushover alert failed: ${response.status} ${await response.text()}`);
  } catch (error) {
    console.error("Pushover alert failed:", error);
  }
}

async function sendEmail(to: string, subject: string, text: string, html: string | null, replyTo?: string) {
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${Deno.env.get("RESEND_API_KEY")}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: Deno.env.get("ORDERS_FROM_EMAIL") || "QAVERA <orders@qavera.qa>",
      to: [to],
      subject,
      text,
      ...(html ? { html } : {}),
      ...(replyTo ? { reply_to: replyTo } : {}),
    }),
  });
  if (!response.ok) {
    throw new Error(`Resend error ${response.status}: ${await response.text()}`);
  }
}

async function handleNewOrder(order: Record<string, any>) {
  const items = await loadItems(order.id);
  const shopInbox = Deno.env.get("CONTACT_TO_EMAIL")!;
  const payment = paymentLabel(order);
  const when = scheduleText(order);
  const tasks: Promise<void>[] = [];

  // 1. Notice to QAVERA (plain text, easy to read on a phone).
  const shopText = [
    `New order ${order.order_number}${order.source === "whatsapp" ? " (WhatsApp / phone, added by admin)" : ""}`,
    "",
    `${isPickup(order) ? "PICKUP" : "DELIVERY"}: ${when || "no date chosen"}`,
    "",
    order.is_gift ? `GIFT for: ${order.gift_recipient_name} (${order.gift_recipient_phone})` : null,
    order.is_gift && order.gift_message ? `Gift message: "${order.gift_message}"` : null,
    isFawran(order) ? "PAYMENT: Fawran, check it has arrived before preparing." : null,
    order.payment_method === "card_online" ? "PAYMENT: Paid online by card." : null,
    "",
    `Customer: ${order.customer_name}`,
    `Phone:    ${order.customer_phone}`,
    `Email:    ${order.customer_email || "—"}`,
    "",
    "Items:",
    itemsText(items),
    "",
    `Subtotal: ${qar(order.subtotal)}`,
    Number(order.points_discount) > 0 ? `Points:   -${qar(order.points_discount)} (${order.points_used} points)` : null,
    Number(order.discount_amount) > 0 ? `Discount: -${qar(order.discount_amount)}${order.discount_reason ? ` (${order.discount_reason})` : ""}` : null,
    isPickup(order) ? "Pickup:   free" : Number(order.delivery_waived) > 0
      ? `Delivery: free (was ${qar(order.delivery_waived)}, ${order.promo_code || "offer"})`
      : `Delivery: ${qar(order.delivery_fee)}`,
    order.promo_code ? `Offer code: ${order.promo_code}${order.promo_member ? ` · member ${order.promo_member}` : ""}` : null,
    `TOTAL:    ${qar(order.total)}`,
    `Payment:  ${payment}`,
    "",
    ...(isPickup(order) ? ["Customer collects from the shop."] : ["Deliver to:", order.delivery_area, order.delivery_address]),
    order.notes ? `\nNotes: ${order.notes}` : null,
    "",
    `Manage orders: ${SITE_URL}/admin.html`,
  ].filter((line) => line !== null).join("\n");

  tasks.push(sendEmail(
    shopInbox,
    `New order ${order.order_number} — ${isPickup(order) ? "Pickup" : "Delivery"} ${when} — ${order.customer_name} — ${qar(order.total)}`,
    shopText,
    null,
    order.customer_email || undefined,
  ));

  // WhatsApp alert for orders from the website (orders added on the admin
  // page were entered by the team, so no alert).
  if (order.source !== "whatsapp") {
    const alertText = [
      `*New QAVERA order ${order.order_number}*`,
      `${isPickup(order) ? "Pickup" : "Delivery"}: ${when || "no date chosen"}`,
      order.is_gift ? `Gift for ${order.gift_recipient_name}` : null,
      "",
      `${order.customer_name} · ${order.customer_phone}`,
      ...items.map((item) => {
        const flavors = (item.customization || []).filter((f) => Number(f.quantity) > 0);
        return `- ${item.product_name} (${item.variant_name}) x${item.quantity}` +
          (flavors.length ? `\n   ${flavors.map((f) => `${f.quantity} ${f.name}`).join(", ")}` : "");
      }),
      "",
      `Total: ${qar(order.total)} · ${payment}`,
      isPickup(order) ? null : `To: ${order.delivery_area}`,
      isFawran(order) ? "Fawran: check it has arrived before preparing." : null,
      "",
      `${SITE_URL}/admin.html`,
    ].filter((line) => line !== null).join("\n");
    tasks.push(sendWhatsAppAlerts(alertText));
    tasks.push(sendPushoverAlert(
      `New order ${order.order_number} · ${qar(order.total)}`,
      alertText.split("\n").slice(1).join("\n").trim(),
    ));
  }

  // 2. Confirmation to the customer.
  if (order.customer_email) {
    const html = layout(
      "Order received",
      "Thank you for your order",
      `<p style="margin:0;text-align:center;">Hello ${escapeHtml(firstName(order.customer_name))}, we have received your order
        <strong>${escapeHtml(order.order_number)}</strong>. We will contact you shortly to confirm your ${isPickup(order) ? "pickup" : "delivery"}.</p>
       ${isFawran(order) ? `<p style="margin:16px 0 0;padding:12px 14px;border:1px solid #C4A980;text-align:center;">${escapeHtml(fawranText(order))}</p>` : ""}
       ${orderSummaryHtml(order, items)}`,
    );
    const text = [
      `Hello ${firstName(order.customer_name)},`,
      "",
      `Thank you for your order ${order.order_number}. We will contact you shortly to confirm your ${isPickup(order) ? "pickup" : "delivery"}.`,
      "",
      isFawran(order) ? fawranText(order) : null,
      isFawran(order) ? "" : null,
      order.is_gift ? `Gift for: ${order.gift_recipient_name}` : null,
      when ? `${isPickup(order) ? "Pickup" : "Delivery"}: ${when}` : null,
      "",
      itemsText(items),
      "",
      `Total: ${qar(order.total)} (${payment})`,
      "",
      ...(isPickup(order) ? ["Pickup from:", SHOP_ADDRESS] : ["Deliver to:", order.delivery_area, order.delivery_address]),
      "",
      "QAVERA",
    ].filter((line) => line !== null).join("\n");
    tasks.push(sendEmail(order.customer_email, `Your QAVERA order ${order.order_number}`, text, html, shopInbox));
  }

  await Promise.all(tasks);
}

async function handleStatusChange(order: Record<string, any>) {
  if (!order.customer_email) return;
  const shopInbox = Deno.env.get("CONTACT_TO_EMAIL")!;
  const name = firstName(order.customer_name);

  if (order.status === "out_for_delivery" && isPickup(order)) {
    const html = layout(
      "Ready for pickup",
      "Your order is ready",
      `<p style="margin:0;text-align:center;">Hello ${escapeHtml(name)}, your order
        <strong>${escapeHtml(order.order_number)}</strong> is ready to collect${scheduleText(order) ? ` on <strong>${escapeHtml(scheduleText(order))}</strong>` : ""}.</p>
       <p style="margin:14px 0 0;text-align:center;">${escapeHtml(SHOP_ADDRESS)}</p>
       <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:18px;">
         ${row("Total", qar(order.total), true)}
         ${row("Payment", escapeHtml(paymentLabel(order)))}
       </table>`,
    );
    const text = `Hello ${name},\n\nYour order ${order.order_number} is ready to collect` +
      (scheduleText(order) ? ` on ${scheduleText(order)}` : "") + `.\n${SHOP_ADDRESS}\n\nTotal: ${qar(order.total)}\n\nQAVERA`;
    await sendEmail(order.customer_email, `Your QAVERA order ${order.order_number} is ready for pickup`, text, html, shopInbox);
  } else if (order.status === "out_for_delivery") {
    const html = layout(
      "On its way",
      "Your order is on its way",
      `<p style="margin:0;text-align:center;">Hello ${escapeHtml(name)}, your order
        <strong>${escapeHtml(order.order_number)}</strong> is out for delivery${order.is_gift ? ` to ${escapeHtml(order.gift_recipient_name)}` : " and will reach you soon"}.</p>
       <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:18px;">
         ${row("Total", qar(order.total), true)}
         ${row("Payment", escapeHtml(PAYMENT_LABELS[order.payment_method] || order.payment_method))}
       </table>`,
    );
    const text = `Hello ${name},\n\nYour order ${order.order_number} is out for delivery${order.is_gift ? ` to ${order.gift_recipient_name}` : " and will reach you soon"}.\n\n` +
      `Total: ${qar(order.total)}\n\nQAVERA`;
    await sendEmail(order.customer_email, `Your QAVERA order ${order.order_number} is on its way`, text, html, shopInbox);
  }

  if (order.status === "delivered") {
    const points = Number(order.points_earned || 0);
    const pointsLine = points > 0
      ? `You earned <strong>${points} QAVERA points</strong> with this order.`
      : "";
    const html = layout(
      isPickup(order) ? "Collected" : "Delivered",
      "Enjoy your QAVERA",
      `<p style="margin:0;text-align:center;">Hello ${escapeHtml(name)}, your order
        <strong>${escapeHtml(order.order_number)}</strong> has been ${isPickup(order) ? "collected" : "delivered"}. Thank you for choosing QAVERA.</p>
       ${pointsLine ? `<p style="margin:16px 0 0;text-align:center;">${pointsLine}<br>
         <a href="${SITE_URL}/account.html" style="color:#9A7A2E;">See your points</a></p>` : ""}`,
    );
    const text = `Hello ${name},\n\nYour order ${order.order_number} has been ${isPickup(order) ? "collected" : "delivered"}. Thank you for choosing QAVERA.\n` +
      (points > 0 ? `\nYou earned ${points} QAVERA points with this order.\n` : "") + "\nQAVERA";
    await sendEmail(order.customer_email, `Your QAVERA order ${order.order_number} has been ${isPickup(order) ? "collected" : "delivered"}`, text, html, shopInbox);
  }
}

// Card online order still not paid 20+ minutes after it was placed
// (flagged by the database job in 071_card_unpaid_alert.sql).
async function handleUnpaidCard(order: Record<string, any>) {
  const when = scheduleText(order);
  const text = [
    `CARD PAYMENT NOT COMPLETED: ${order.order_number}`,
    "",
    "The customer chose to pay online by card but did not finish the payment.",
    "Do not prepare it yet: contact the customer (payment link again, or change to cash / Fawran).",
    "",
    `${isPickup(order) ? "Pickup" : "Delivery"}: ${when || "no date chosen"}`,
    `Customer: ${order.customer_name} · ${order.customer_phone}`,
    `Total:    ${qar(order.total)}`,
    "",
    `Manage orders: ${SITE_URL}/admin.html`,
  ].join("\n");
  const subject = `⚠ Not paid: ${order.order_number} (card payment not completed)`;
  await Promise.all([
    sendEmail(Deno.env.get("CONTACT_TO_EMAIL")!, subject, text, null),
    sendPushoverAlert(subject, text),
    sendWhatsAppAlerts(text),
  ]);
}

Deno.serve(async (req) => {
  const secret = Deno.env.get("CONTACT_WEBHOOK_SECRET");
  if (!secret || req.headers.get("x-webhook-secret") !== secret) {
    return new Response("Unauthorized", { status: 401 });
  }

  const payload = await req.json().catch(() => null);
  if (payload?.table !== "orders" || !payload?.record) {
    return new Response("Ignored", { status: 200 });
  }

  // Shop sales from the POS are paid on the spot: no emails.
  if (payload.record.source === "store") {
    return new Response("Ignored (shop sale)", { status: 200 });
  }

  const cardOnline = payload.record.payment_method === "card_online";
  try {
    if (payload.type === "INSERT") {
      // Card online: wait until the customer has paid.
      if (!cardOnline || payload.record.payment_status === "paid") await handleNewOrder(payload.record);
    } else if (payload.type === "UPDATE" && cardOnline && payload.record.card_unpaid_alert_at
               && !payload.old_record?.card_unpaid_alert_at) {
      // Still unpaid after 20 minutes: warn the team (only for recent orders).
      const ageHours = (Date.now() - new Date(payload.record.created_at).getTime()) / 3600000;
      if (payload.record.payment_status !== "paid" && payload.record.status !== "cancelled" && ageHours < 8) {
        await handleUnpaidCard(payload.record);
      }
    } else if (payload.type === "UPDATE" && cardOnline && payload.record.online_paid_at
               && !payload.old_record?.online_paid_at) {
      // Just paid online (set by the card-payment function).
      await handleNewOrder(payload.record);
    } else if (payload.type === "UPDATE" && payload.old_record?.status !== payload.record.status) {
      await handleStatusChange(payload.record);
    }
  } catch (error) {
    console.error(error);
    return new Response("Email failed", { status: 502 });
  }

  return new Response("OK", { status: 200 });
});
