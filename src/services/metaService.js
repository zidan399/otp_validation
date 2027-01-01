const axios = require("axios");
const config = require("../config");
const { logger, maskPhone } = require("../helpers/logger");

/**
 * Login codes through the official WhatsApp Cloud API (Meta), not Evolution.
 *
 * Meta allows free text only inside the 24-hour window after the farmer wrote
 * to us, so a login code goes out as an approved AUTHENTICATION template with a
 * copy-code button. The template's wording is fixed by Meta; we fill only the
 * code — once in the body and once in the button.
 *
 * Returns { success, messageId } or { success: false, error } with the same
 * error names whatsappService uses, so callers treat both paths alike.
 */
exports.sendOtpTemplate = async (phone, code, lang) => {
  const { graphVersion, phoneNumberId, accessToken, templateName, templateLangs, defaultLang } = config.meta;
  // Meta names some translations by region ("en_US"); the apps send "en".
  const language = templateLangs.find((l) => l === lang || l.split("_")[0] === lang) || defaultLang;

  try {
    const response = await axios.post(
      `https://graph.facebook.com/${graphVersion}/${phoneNumberId}/messages`,
      {
        messaging_product: "whatsapp",
        to: phone,
        type: "template",
        template: {
          name: templateName,
          language: { code: language },
          components: [
            { type: "body", parameters: [{ type: "text", text: code }] },
            { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: code }] },
          ],
        },
      },
      {
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        timeout: config.requestTimeoutMs,
      },
    );
    return { success: true, messageId: response.data?.messages?.[0]?.id };
  } catch (error) {
    const result = { success: false, error: classifyMetaError(error) };
    logger.error(
      {
        phone: maskPhone(phone),
        status: error.response?.status,
        metaCode: error.response?.data?.error?.code,
        message: error.response?.data?.error?.message || error.message,
        error: result.error,
      },
      "[Meta] OTP template send failed",
    );
    return result;
  }
};

/** Meta's numeric error codes → the error names the rest of the service uses. */
function classifyMetaError(error) {
  if (["ECONNABORTED", "ETIMEDOUT", "ERR_CANCELED"].includes(error.code)) return "TIMEOUT";
  const code = error.response?.data?.error?.code;
  if (code === 131026) return "NOT_ON_WHATSAPP"; // message undeliverable to this number
  if (code === 190 || code === 10 || code === 200) return "META_AUTH"; // token expired / no permission
  if (code === 132000 || code === 132001 || code === 132012) return "META_TEMPLATE"; // template missing / params wrong
  if ([4, 80007, 130429, 131048, 131056].includes(code)) return "META_RATE_LIMIT";
  return "GATEWAY_ERROR";
}

exports.classifyMetaError = classifyMetaError;
