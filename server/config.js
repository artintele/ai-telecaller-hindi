import dotenv from "dotenv";
dotenv.config();

function required(name) {
  const v = process.env[name];
  if (!v || v.trim() === "" || v.includes("your_") || v.includes("xxx")) {
    return null;
  }
  return v.trim();
}

export const config = {
  port: parseInt(process.env.PORT || "3000", 10),
  publicUrl: (process.env.PUBLIC_URL || "").trim().replace(/\/$/, ""),

  sarvam: {
    apiKey: required("SARVAM_API_KEY"),
    sttModel: process.env.SARVAM_STT_MODEL || "saarika:v2.5",
    ttsModel: process.env.SARVAM_TTS_MODEL || "bulbul:v2",
    speaker: process.env.SARVAM_TTS_SPEAKER || "anushka",
    baseUrl: "https://api.sarvam.ai",
  },

  gemini: {
    apiKey: required("GEMINI_API_KEY"),
    model: process.env.GEMINI_MODEL || "gemini-2.5-flash",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  },

  twilio: {
    accountSid: required("TWILIO_ACCOUNT_SID"),
    authToken: required("TWILIO_AUTH_TOKEN"),
    phoneNumber: required("TWILIO_PHONE_NUMBER"),
  },
};

/** Report which integrations are configured (used by the /api/health endpoint). */
export function integrationStatus() {
  return {
    sarvam: Boolean(config.sarvam.apiKey),
    gemini: Boolean(config.gemini.apiKey),
    twilio: Boolean(
      config.twilio.accountSid &&
        config.twilio.authToken &&
        config.twilio.phoneNumber
    ),
    publicUrl: Boolean(config.publicUrl),
  };
}
