import makeWASocket, { DisconnectReason, jidNormalizedUser } from "baileys";
import pino from "pino";
import path from "path";
import { fileURLToPath } from "url";
import { useSQLiteAuthState } from "./sqlite-auth.js";
import qrcode from "qrcode-terminal";
import googleLibPhoneNumber from "google-libphonenumber";

const phoneUtil = googleLibPhoneNumber.PhoneNumberUtil.getInstance();

// Get paths relative to this ES module
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Database settings
const DB_PATH = path.join(__dirname, "../session.db");
const SESSION_ID = "main_session";

// Reconnection delays as requested: 5s, 10s, 15s, 20s, 25s
const RECONNECT_DELAYS = [5000, 10000, 15000, 20000, 25000];

let reconnectAttempt = 0;
let authState = null;
let sock = null;
let isClosedPermanently = false;

/**
 * Validates a phone number using Google libphonenumber or checks if it is a valid LID format.
 * @param {string} inputStr - The raw number or JID input
 * @returns {boolean} True if valid, false otherwise
 */
function validateInputNumber(inputStr) {
  const cleanInput = inputStr.trim().toLowerCase();

  // 1. If it's a LID, check with a simple regex
  if (cleanInput.endsWith("@lid")) {
    const lidPhonePart = cleanInput.split("@")[0];
    return /^\d+$/.test(lidPhonePart);
  }

  // 2. Otherwise, check using google-libphonenumber
  const cleanNumber = cleanInput.replace(/[\s\-\(\)\+]/g, "").split("@")[0];
  try {
    const numberToParse = cleanInput.startsWith("+")
      ? cleanInput
      : "+" + cleanNumber;
    const parsedNumber = phoneUtil.parse(numberToParse, "ZZ");
    return phoneUtil.isValidNumber(parsedNumber);
  } catch (e) {
    return false;
  }
}

/**
 * Initializes the SQLite Auth State and starts the connection process.
 */
async function startWhatsApp() {
  isClosedPermanently = false;
  reconnectAttempt = 0;

  // Initialize the SQLite auth state provider if it hasn't been initialized yet
  if (!authState) {
    console.log(
      `[System] Initializing SQLite Auth State database at: ${DB_PATH}`,
    );
    authState = await useSQLiteAuthState(DB_PATH, SESSION_ID);
  }

  await connectToWhatsApp();
}

/**
 * Wraps an async Baileys event handler so a thrown error is logged instead of
 * becoming an unhandled rejection - which, since Node 15, terminates the process.
 * A long-running bot must survive a transient send/network failure.
 *
 * @param {string} name - Event name, used for logging.
 * @param {(...args: any[]) => Promise<void>} handler - The async handler to guard.
 * @returns {(...args: any[]) => Promise<void>} The guarded handler.
 */
function safeHandler(name, handler) {
  return async (...args) => {
    try {
      await handler(...args);
    } catch (err) {
      console.error(`[WA] Unhandled error in "${name}" handler:`, err);
    }
  };
}

/**
 * Creates a connection to WhatsApp.
 */
async function connectToWhatsApp() {
  if (isClosedPermanently) {
    console.log(
      "[WA] Connection is marked as closed permanently. Aborting connection attempt.",
    );
    return;
  }

  console.log("[WA] Connecting to WhatsApp...");

  // Create the socket using Baileys rc14
  sock = makeWASocket({
    auth: authState.state,
    // Baileys is silent by default; set LOG_LEVEL=warn (or debug) to surface its output.
    logger: pino({ level: process.env.LOG_LEVEL || "silent" }),
    // Skip the full history download, but leave Baileys' default history handling
    // in place. Rejecting every history sync (shouldSyncHistoryMessage: () => false)
    // stops Baileys from ever recording the initial LID -> phone-number mappings,
    // and getPNForLID has no network fallback - so whitelisted callers that reach us
    // over a @lid identifier would never resolve and would be rejected anyway.
    syncFullHistory: false,
  });

  // Listen to connection updates
  sock.ev.on(
    "connection.update",
    safeHandler("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        console.log(
          "\n================================================================",
        );
        console.log(
          "[WA] New QR code generated. Please scan it with WhatsApp App:",
        );
        qrcode.generate(qr, { small: true });
        console.log(
          "================================================================\n",
        );
      }

      if (connection === "open") {
        console.log("[WA] Connection successfully established!");
        reconnectAttempt = 0; // Reset reconnection attempt counter on success
      }

      if (connection === "close") {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        console.warn(
          `[WA] Connection closed. Status Code: ${statusCode || "unknown"}. Should Reconnect: ${shouldReconnect}`,
        );

        if (shouldReconnect) {
          // If not logged out, attempt auto-reconnect with specific delays
          if (reconnectAttempt < RECONNECT_DELAYS.length) {
            const delay = RECONNECT_DELAYS[reconnectAttempt];
            console.log(
              `[WA] Reconnect Attempt ${reconnectAttempt + 1}/${RECONNECT_DELAYS.length} in ${delay / 1000} seconds...`,
            );
            reconnectAttempt++;

            setTimeout(() => {
              connectToWhatsApp().catch((err) => {
                console.error("[WA] Reconnect attempt failed:", err);
              });
            }, delay);
          } else {
            console.error(
              `[WA] Reconnection failed after all ${RECONNECT_DELAYS.length} attempts. Closing permanently.`,
            );
            await handlePermanentClose(false); // Close connection permanently but keep DB session
          }
        } else {
          console.error(
            "[WA] Session logged out. Removing credentials and closing permanently.",
          );
          await handlePermanentClose(true); // Logged out, so remove session credentials from DB
        }
      }
    }),
  );

  // Listen to credentials save request from Baileys
  sock.ev.on(
    "creds.update",
    safeHandler("creds.update", async () => {
      await authState.saveCreds();
    }),
  );

  sock.ev.on(
    "call",
    safeHandler("call", async (callEvents) => {
      for (const call of callEvents) {
        if (call.status === "offer") {
          // Check if call rejection feature is enabled
          const rejectEnabled = await authState.isRejectEnabled();
          if (!rejectEnabled) {
            console.log(
              `[Call] Call rejecter is disabled. Allowing incoming call from ${call.from} to ring...`,
            );
            continue;
          }

          // Resolve JID if caller identifier is a LID
          let callerJid = call.from;
          if (call.callerPn) {
            callerJid = call.callerPn;
          } else if (call.from.endsWith("@lid")) {
            try {
              const pn = await sock.signalRepository.lidMapping.getPNForLID(
                call.from,
              );
              if (pn) {
                callerJid = pn;
              }
            } catch (err) {
              console.error(
                `[Call] Error resolving LID mapping for ${call.from}:`,
                err,
              );
            }
          }

          // Check if either LID or JID is whitelisted in authExceptions
          const isAllowed =
            (await authState.isException(call.from)) ||
            (callerJid && (await authState.isException(callerJid)));

          if (isAllowed) {
            console.log(
              `[Call] Incoming call from whitelisted caller: ${callerJid} (LID: ${call.from}). Allowing to ring...`,
            );
            continue;
          }

          console.log(
            `[Call] Rejecting call from: ${callerJid} (LID: ${call.from})...`,
          );

          await sock.rejectCall(call.id, call.from);

          await new Promise((resolve) => setTimeout(resolve, 1000));

          await sock.sendMessage(call.from, {
            text: `العربية:
أهلاً بك! لتسجيل طلبك بشكل صحيح، يرجى إرساله في رسالة أو (ريكورد). الرقم لا يستقبل مكالمات، وسيتم الرد عليك مباشرة عند بدء ساعات العمل أو في أقرب فرصة.
English:
Welcome! To log your request correctly, please send it via text or voice note. This number does not accept calls, and we will reply as soon as working hours start or at the earliest opportunity.`,
          });
        }
      }
    }),
  );

  // Listen for incoming messages to handle exception commands
  sock.ev.on(
    "messages.upsert",
    safeHandler("messages.upsert", async (m) => {
      if (m.type !== "notify") return;

      for (const msg of m.messages) {
        // ONLY allow messages sent by the bot owner (fromMe)
        if (!msg.key.fromMe) continue;

        const text =
          msg.message?.conversation ||
          msg.message?.extendedTextMessage?.text ||
          "";
        const from = msg.key.remoteJid;
        const myJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;

        if (text.startsWith("!addExcept ")) {
          const inputNumber = text.replace("!addExcept ", "").trim();
          if (inputNumber) {
            // Normalize input (strip spaces, dashes, brackets, and + sign)
            const cleanInput = inputNumber.replace(/[\s\-\(\)\+]/g, "");
            const myPhone = myJid ? myJid.split("@")[0].replace(/\D/g, "") : "";
            const isSelf =
              myPhone &&
              (cleanInput === myPhone || cleanInput.includes(myPhone));

            // Validate phone number format
            if (!validateInputNumber(cleanInput)) {
              if (!isSelf) {
                await sock.sendMessage(from, {
                  text: "❌ Invalid phone number format. Please provide a valid international phone number.",
                });
              }
              continue;
            }

            try {
              await addException(cleanInput);
              if (!isSelf) {
                await sock.sendMessage(from, {
                  text: `✅ Added call exception for: ${cleanInput}`,
                });
              }
            } catch (err) {
              if (!isSelf) {
                await sock.sendMessage(from, {
                  text: `❌ Failed to add exception: ${err.message}`,
                });
              }
            }
          }
        } else if (text.startsWith("!removeExcept ")) {
          const inputNumber = text.replace("!removeExcept ", "").trim();
          if (inputNumber) {
            const isAll = inputNumber.toLowerCase() === "all";
            const cleanInput = isAll
              ? "all"
              : inputNumber.replace(/[\s\-\(\)\+]/g, "");
            const myPhone = myJid ? myJid.split("@")[0].replace(/\D/g, "") : "";
            const isSelf =
              !isAll &&
              myPhone &&
              (cleanInput === myPhone || cleanInput.includes(myPhone));

            if (!isAll) {
              // Validate phone number format for removal if not "all"
              if (!validateInputNumber(cleanInput)) {
                if (!isSelf) {
                  await sock.sendMessage(from, {
                    text: "❌ Invalid phone number format. Please provide a valid international phone number.",
                  });
                }
                continue;
              }
            }

            try {
              if (isAll) {
                await removeAllExceptions();
                await sock.sendMessage(from, {
                  text: "✅ Removed all call exceptions from the whitelist.",
                });
              } else {
                await removeException(cleanInput);
                if (!isSelf) {
                  await sock.sendMessage(from, {
                    text: `✅ Removed call exception for: ${cleanInput}`,
                  });
                }
              }
            } catch (err) {
              if (!isSelf) {
                await sock.sendMessage(from, {
                  text: `❌ Failed to remove exception: ${err.message}`,
                });
              }
            }
          }
        } else if (text.trim() === "!listExcept") {
          try {
            const list = await getExceptions();
            const responseText =
              list.length > 0
                ? `📋 *Call Exceptions Whitelist:*\n\n${list.map((jid, idx) => `${idx + 1}. ${jid}`).join("\n")}`
                : "📋 No call exceptions found in the whitelist.";
            await sock.sendMessage(from, { text: responseText });
          } catch (err) {
            await sock.sendMessage(from, {
              text: `❌ Failed to retrieve exceptions list: ${err.message}`,
            });
          }
        } else if (text.startsWith("!reject ")) {
          const action = text.replace("!reject ", "").trim().toLowerCase();
          if (action === "enable" || action === "on" || action === "true") {
            try {
              await setRejectEnabled(true);
              await sock.sendMessage(from, {
                text: "✅ Call rejecter has been ENABLED. Incoming calls from non-whitelisted numbers will be rejected.",
              });
            } catch (err) {
              await sock.sendMessage(from, {
                text: `❌ Failed to enable call rejecter: ${err.message}`,
              });
            }
          } else if (
            action === "disable" ||
            action === "off" ||
            action === "false"
          ) {
            try {
              await setRejectEnabled(false);
              await sock.sendMessage(from, {
                text: "⚠️ Call rejecter has been DISABLED. Incoming calls will ring normally.",
              });
            } catch (err) {
              await sock.sendMessage(from, {
                text: `❌ Failed to disable call rejecter: ${err.message}`,
              });
            }
          } else if (action === "status") {
            try {
              const enabled = await isRejectEnabled();
              await sock.sendMessage(from, {
                text: `ℹ️ Call rejecter is currently: *${enabled ? "ENABLED ✅" : "DISABLED ⚠️"}*`,
              });
            } catch (err) {
              await sock.sendMessage(from, {
                text: `❌ Failed to get rejecter status: ${err.message}`,
              });
            }
          }
        } else if (text.trim() === "!reject") {
          try {
            const current = await isRejectEnabled();
            const next = !current;
            await setRejectEnabled(next);
            await sock.sendMessage(from, {
              text: `🔄 Call rejecter has been toggled. It is now *${next ? "ENABLED ✅" : "DISABLED ⚠️"}*.`,
            });
          } catch (err) {
            await sock.sendMessage(from, {
              text: `❌ Failed to toggle call rejecter: ${err.message}`,
            });
          }
        }
      }
    }),
  );
}

/**
 * Handles permanent close of the session, including optional database clean up.
 *
 * @param {boolean} removeSession - If true, clears authentication session from database.
 */
export async function handlePermanentClose(removeSession = false) {
  isClosedPermanently = true;

  // 1. Close current websocket session if open
  if (sock) {
    try {
      console.log("[System] Closing WhatsApp socket...");
      sock.end(undefined); // Close connection cleanly
    } catch (err) {
      console.error("[System] Error closing WhatsApp socket:", err);
    }
  }

  // 2. Clean up database session if logged out
  if (removeSession && authState) {
    try {
      console.log("[System] Removing session data from SQLite database...");
      await authState.clearSession();
    } catch (err) {
      console.error("[System] Error cleaning up session from DB:", err);
    }
  }

  // 3. Close the SQLite Database connection
  if (authState) {
    try {
      await authState.closeDB();
      authState = null; // Reset authState reference
    } catch (err) {
      console.error("[System] Error closing SQLite database:", err);
    }
  }

  console.log("[System] Permanent close completed successfully.");
}

/**
 * Add a number or JID to call exceptions (allowing them to call/ring)
 * @param {string} jidOrPhone - WhatsApp ID or phone number (e.g. "+1234567890" or "1234567890@s.whatsapp.net")
 */
export async function addException(jidOrPhone) {
  if (!authState) {
    throw new Error(
      "Database not initialized. Please call startWhatsApp() first.",
    );
  }
  await authState.addException(jidOrPhone);
  console.log(`[Exception] Added call exception for: ${jidOrPhone}`);
}

/**
 * Remove a number or JID from call exceptions
 * @param {string} jidOrPhone - WhatsApp ID or phone number
 */
export async function removeException(jidOrPhone) {
  if (!authState) {
    throw new Error(
      "Database not initialized. Please call startWhatsApp() first.",
    );
  }
  await authState.removeException(jidOrPhone);
  console.log(`[Exception] Removed call exception for: ${jidOrPhone}`);
}

/**
 * Get all current call exceptions
 * @returns {Promise<string[]>} List of WhatsApp JIDs
 */
export async function getExceptions() {
  if (!authState) {
    throw new Error(
      "Database not initialized. Please call startWhatsApp() first.",
    );
  }
  return await authState.getExceptions();
}

/**
 * Remove all call exceptions from the whitelist
 */
export async function removeAllExceptions() {
  if (!authState) {
    throw new Error(
      "Database not initialized. Please call startWhatsApp() first.",
    );
  }
  await authState.removeAllExceptions();
  console.log("[Exception] Removed all call exceptions.");
}

/**
 * Check if the call rejecter feature is currently enabled
 * @returns {Promise<boolean>} Current reject status
 */
export async function isRejectEnabled() {
  if (!authState) {
    throw new Error(
      "Database not initialized. Please call startWhatsApp() first.",
    );
  }
  return await authState.isRejectEnabled();
}

/**
 * Enable or disable the call rejecter feature
 * @param {boolean} enabled - True to enable, false to disable
 */
export async function setRejectEnabled(enabled) {
  if (!authState) {
    throw new Error(
      "Database not initialized. Please call startWhatsApp() first.",
    );
  }
  await authState.setRejectEnabled(enabled);
  console.log(
    `[Config] Call rejecter is now: ${enabled ? "ENABLED" : "DISABLED"}`,
  );
}

export { startWhatsApp };

// Start the process automatically if this file is run directly
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  startWhatsApp().catch((err) => {
    console.error("[System] Fatal error starting WhatsApp client:", err);
  });
}
