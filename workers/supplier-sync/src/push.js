/**
 * Phone push via ntfy.sh, the same route spbc-orders uses for operator alerts
 * (the T-Mobile email-to-SMS gateway rejects mail, so texts never arrived).
 * Needs NTFY_TOPIC (Worker SECRET, never committed): use the same topic as spbc-orders.
 * Privacy: ntfy.sh is public and the topic is the only protection, so a push carries
 * only an order number and a link: never a name, items, address or anything health-related.
 * No-op when NTFY_TOPIC is unset; never throws.
 */
export function pushReady(env) {
  return !!String(env.NTFY_TOPIC || '').trim();
}

function ascii(s) {
  return String(s).replace(/[^\x20-\x7E]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
}

export async function sendPush(env, { title, message, click }) {
  const topic = String(env.NTFY_TOPIC || '').trim();
  if (!topic) return false;
  try {
    const headers = { Title: ascii(title), Priority: 'high', Tags: 'bell' };
    if (click) headers.Click = click;
    const res = await fetch(`${env.NTFY_URL || 'https://ntfy.sh'}/${encodeURIComponent(topic)}`, {
      method: 'POST',
      headers,
      body: String(message || '').slice(0, 400),
    });
    return res.ok;
  } catch {
    return false;
  }
}
