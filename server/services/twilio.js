// ─────────────────────────────────────────────────────────────
// Twilio — places the outbound call and hands the media stream to
// our WebSocket, where Sarvam + Gemini take over.
// ─────────────────────────────────────────────────────────────
import twilio from "twilio";
import { config } from "../config.js";

let client = null;
export function twilioClient() {
  if (!client) {
    if (!config.twilio.accountSid || !config.twilio.authToken) {
      throw new Error("Twilio credentials not configured");
    }
    client = twilio(config.twilio.accountSid, config.twilio.authToken);
  }
  return client;
}

/**
 * Place an outbound call. Twilio will fetch TwiML from `${PUBLIC_URL}/twiml`,
 * which connects the call's audio to our media-stream WebSocket.
 * @param {string} to  E.164 destination number, e.g. +9198XXXXXXXX
 */
export async function placeCall(to) {
  if (!config.publicUrl) {
    throw new Error(
      "PUBLIC_URL is not set. Start a tunnel (e.g. ngrok) and set PUBLIC_URL in .env so Twilio can reach this server."
    );
  }
  const call = await twilioClient().calls.create({
    to,
    from: config.twilio.phoneNumber,
    url: `${config.publicUrl}/twiml`,
    // If nobody answers / machine detection, keep it simple for the demo.
    machineDetection: "Enable",
  });
  return { sid: call.sid, to, from: config.twilio.phoneNumber };
}

/**
 * Build the TwiML that bridges the call audio into our WebSocket.
 * We use <Connect><Stream> for bidirectional 8kHz μ-law media.
 *
 * The WS host is taken from the incoming request's Host header when available,
 * so the stream URL always matches whatever public host Twilio actually used to
 * reach us — no dependency on PUBLIC_URL being in sync with the live tunnel.
 * Falls back to PUBLIC_URL if there's no request (e.g. a manual call).
 * @param {import('http').IncomingMessage} [req]
 */
export function buildStreamTwiml(req) {
  const host = req?.headers?.host;
  const base = host ? `wss://${host}` : config.publicUrl.replace(/^http/, "ws");
  const wsUrl = `${base}/media`;
  const response = new twilio.twiml.VoiceResponse();
  const connect = response.connect();
  connect.stream({ url: wsUrl });
  return response.toString();
}
