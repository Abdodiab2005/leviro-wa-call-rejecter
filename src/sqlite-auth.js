import sqlite3 from "sqlite3";
import { initAuthCreds, BufferJSON, proto, jidNormalizedUser } from "baileys";

/**
 * Custom authentication state provider that stores auth credentials and keys in a SQLite database.
 * Supports multiple sessions using a `session_id`.
 *
 * @param {string} dbPath - Absolute or relative path to the SQLite database file.
 * @param {string} sessionId - The identifier for the WhatsApp session (default: 'default').
 */
export const useSQLiteAuthState = async (dbPath, sessionId = "default") => {
  // Open the SQLite database
  const db = new sqlite3.Database(dbPath);

  // Promisified helper to run SQL commands (INSERT, UPDATE, DELETE, CREATE)
  const run = (sql, params = []) => {
    return new Promise((resolve, reject) => {
      db.run(sql, params, function (err) {
        if (err) reject(err);
        else resolve(this);
      });
    });
  };

  // Promisified helper to query a single row (SELECT)
  const get = (sql, params = []) => {
    return new Promise((resolve, reject) => {
      db.get(sql, params, (err, row) => {
        if (err) reject(err);
        else resolve(row);
      });
    });
  };

  // Promisified helper to query multiple rows (SELECT)
  const all = (sql, params = []) => {
    return new Promise((resolve, reject) => {
      db.all(sql, params, (err, rows) => {
        if (err) reject(err);
        else resolve(rows || []);
      });
    });
  };

  // Normalizes a phone number or JID into the single canonical form used as the
  // whitelist primary key. WhatsApp hands us JIDs that carry a device suffix
  // ("123:4@s.whatsapp.net", "987:2@lid"); jidNormalizedUser strips it so a
  // number whitelisted once matches every device that number calls from.
  const normalizeJid = (jidOrPhone) => {
    if (typeof jidOrPhone !== "string") return "";
    const clean = jidOrPhone.trim();
    if (!clean) return "";

    if (clean.includes("@")) {
      return jidNormalizedUser(clean) || clean;
    }

    // Bare number: drop any device suffix, then keep digits only.
    const digits = clean.split(":")[0].replace(/\D/g, "");
    return digits ? `${digits}@s.whatsapp.net` : "";
  };

  // Ensure the tables exist
  // session_id allows storing credentials/keys for multiple WhatsApp accounts in a single DB.
  await run(`
        CREATE TABLE IF NOT EXISTS auth_store (
            session_id TEXT,
            key TEXT,
            value TEXT,
            PRIMARY KEY (session_id, key)
        )
    `);

  await run(`
        CREATE TABLE IF NOT EXISTS call_exceptions (
            jid TEXT PRIMARY KEY
        )
    `);

  // Reads data and parses it with Baileys' BufferJSON reviver to restore buffer types correctly
  const readData = async (key) => {
    try {
      const row = await get(
        "SELECT value FROM auth_store WHERE session_id = ? AND key = ?",
        [sessionId, key],
      );
      if (!row) return null;
      return JSON.parse(row.value, BufferJSON.reviver);
    } catch (error) {
      console.error(`[SQLiteAuth] Error reading key "${key}":`, error);
      return null;
    }
  };

  // Writes data and serializes it using Baileys' BufferJSON replacer to preserve buffer types
  const writeData = async (key, data) => {
    try {
      const value = JSON.stringify(data, BufferJSON.replacer);
      await run(
        `INSERT INTO auth_store (session_id, key, value) 
                 VALUES (?, ?, ?) 
                 ON CONFLICT(session_id, key) 
                 DO UPDATE SET value = excluded.value`,
        [sessionId, key, value],
      );
    } catch (error) {
      console.error(`[SQLiteAuth] Error writing key "${key}":`, error);
    }
  };

  // Removes a single key/value pair
  const removeData = async (key) => {
    try {
      await run("DELETE FROM auth_store WHERE session_id = ? AND key = ?", [
        sessionId,
        key,
      ]);
    } catch (error) {
      console.error(`[SQLiteAuth] Error removing key "${key}":`, error);
    }
  };

  // Removes all session data (logout/clean up)
  const removeAllData = async () => {
    try {
      await run("DELETE FROM auth_store WHERE session_id = ?", [sessionId]);
      console.log(`[SQLiteAuth] Cleaned up session: ${sessionId}`);
    } catch (error) {
      console.error("[SQLiteAuth] Error clearing session:", error);
    }
  };

  // Load or initialize the credentials
  let creds = await readData("creds");
  if (!creds) {
    creds = initAuthCreds();
    await writeData("creds", creds);
  }

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = await readData(`${type}-${id}`);
              if (type === "app-state-sync-key" && value) {
                // Reconstruct protobuf objects if sync keys
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              data[id] = value;
            }),
          );
          return data;
        },
        set: async (data) => {
          const tasks = [];
          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              tasks.push(value ? writeData(key, value) : removeData(key));
            }
          }
          await Promise.all(tasks);
        },
      },
    },
    saveCreds: async () => {
      await writeData("creds", creds);
    },
    clearSession: async () => {
      await removeAllData();
    },
    addException: async (jidOrPhone) => {
      const jid = normalizeJid(jidOrPhone);
      await run("INSERT OR IGNORE INTO call_exceptions (jid) VALUES (?)", [
        jid,
      ]);
    },
    removeException: async (jidOrPhone) => {
      const jid = normalizeJid(jidOrPhone);
      await run("DELETE FROM call_exceptions WHERE jid = ?", [jid]);
    },
    removeAllExceptions: async () => {
      await run("DELETE FROM call_exceptions");
    },
    getExceptions: async () => {
      const rows = await all("SELECT jid FROM call_exceptions");
      return rows.map((r) => r.jid);
    },
    isException: async (jidOrPhone) => {
      const jid = normalizeJid(jidOrPhone);
      const row = await get("SELECT 1 FROM call_exceptions WHERE jid = ?", [
        jid,
      ]);
      return !!row;
    },
    isRejectEnabled: async () => {
      const value = await readData("config:reject_calls");
      return value !== false; // defaults to true if not set
    },
    setRejectEnabled: async (enabled) => {
      await writeData("config:reject_calls", !!enabled);
    },
    closeDB: () => {
      return new Promise((resolve, reject) => {
        db.close((err) => {
          if (err) {
            console.error("[SQLiteAuth] Error closing database:", err);
            reject(err);
          } else {
            console.log("[SQLiteAuth] Database connection closed.");
            resolve();
          }
        });
      });
    },
  };
};
