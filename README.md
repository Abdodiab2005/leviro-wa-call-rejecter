# 🚫 WhatsApp Call Rejecter & SQLite Session Manager

[![Node Version](https://img.shields.io/badge/node-%3E%3D20.0.0-blue.svg)](https://nodejs.org)
[![Baileys Version](https://img.shields.io/badge/baileys-v7.0.0--rc14-green.svg)](https://github.com/WhiskeySockets/Baileys)
[![Database](https://img.shields.io/badge/database-SQLite3-lightgrey.svg)](https://www.sqlite.org)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

An automated WhatsApp voice and video call rejecter built with **Baileys rc14**, featuring persistent **SQLite3 authentication state storage**, auto-reconnection logic, and a whitelisting system for call exceptions.

> [!NOTE]
> This project implements a custom SQLite session store. It eliminates the need for storing thousands of scattered JSON files for Baileys auth state and wraps them in a single, robust database.

---

## ✨ Features

- **🚀 Baileys rc14 Core:** Built on top of the latest `baileys` v7 release candidate (`7.0.0-rc14`).
- **🗄️ SQLite Auth Storage:** Multi-session credentials and key storage consolidated inside a single SQLite database (`session.db`).
- **🔁 Reliable Reconnect System:** Exponential backoff auto-reconnection with exact delays: **5s, 10s, 15s, 20s, 25s**.
- **🚪 Logout Cleanup:** Automatically intercepts logged-out states, drops the session from the database, closes database connections, and shuts down the process.
- **☎️ Call Rejection & Auto-Reply:** Rejects all incoming voice/video calls immediately and sends an automated template text message to the caller.
- **🛡️ Call Exceptions (Whitelist):** Whitelist specific phone numbers or WhatsApp JIDs to bypass rejection, allowing their calls to ring normally.

---

## 📦 Installation

Ensure you have [Node.js (>= 20.0.0)](https://nodejs.org) installed on your system.

1. **Clone the repository:**
   ```bash
   git clone https://github.com/your-username/leviro-wa-call-rejecter.git
   cd leviro-wa-call-rejecter
   ```

2. **Install dependencies:**
   ```bash
   npm install
   ```

3. **Rebuild Native SQLite3 bindings (optional):**
   If you experience precompiled binary compatibility issues (such as `GLIBC` errors), compile the sqlite3 binding locally:
   ```bash
   npm rebuild sqlite3 --build-from-source
   ```

---

## 🚀 Usage

### Start Client
Start the application and scan the terminal QR code using your WhatsApp app (Linked Devices):
```bash
npm start
```

### Development Mode (Auto-Reload)
Runs the server with Node watch mode to auto-restart on changes:
```bash
npm run dev
```

### Baileys Logging
Baileys' own logger is silenced by default. Set `LOG_LEVEL` to surface it when debugging a
connection or session problem:
```bash
LOG_LEVEL=warn npm start   # or: debug, trace
```

## 💬 Chat Commands

You can manage call exceptions and toggle call rejection directly from any WhatsApp chat by sending the following commands:

* `!addExcept <phone_number>` - Add a phone number to the whitelist (allows calls to ring).
* `!removeExcept <phone_number>` - Remove a phone number from the whitelist.
* `!removeExcept all` - Clear all exceptions from the whitelist.
* `!listExcept` - List all currently whitelisted numbers.
* `!reject enable` / `on` - Turn ON call rejection (non-whitelisted calls rejected).
* `!reject disable` / `off` - Turn OFF call rejection (all calls ring normally).
* `!reject status` - Check current call rejection state.
* `!reject` - Toggle the call rejection feature status.

---

## 🛠️ Database Schema

The SQLite database (`session.db`) initializes with two tables:

1. **`auth_store`**: Stores Baileys credentials and sync keys.
   - `session_id` (TEXT): Allows storing multiple WhatsApp accounts.
   - `key` (TEXT): The item key.
   - `value` (TEXT): Serialized JSON value (buffers are preserved using `BufferJSON` replacer/reviver).

2. **`call_exceptions`**: Stores whitelist exceptions.
   - `jid` (TEXT, PRIMARY KEY): The normalized WhatsApp ID (e.g., `1234567890@s.whatsapp.net`).

---

## ⚙️ Programmatic API

You can import this module into other services to manage connections and whitelists programmatically:

```javascript
import { 
  startWhatsApp, 
  addException, 
  removeException, 
  removeAllExceptions,
  getExceptions,
  isRejectEnabled,
  setRejectEnabled
} from './src/index.js';

// 1. Start WhatsApp Client
await startWhatsApp();

// 2. Add exceptions (can ring)
await addException('+1234567890'); 
await addException('9876543210@s.whatsapp.net');

// 3. Remove exceptions
await removeException('+1234567890');

// 4. Remove all exceptions
await removeAllExceptions();

// 5. Retrieve all whitelisted numbers
const whitelist = await getExceptions();
console.log('Whitelisted callers:', whitelist);

// 6. Manage rejection status programmatically
await setRejectEnabled(false); // disable call rejection (all calls ring)
const isEnabled = await isRejectEnabled(); // check current status
```

### Auto-Reconnection & Termination Flow

```mermaid
flowchart TD
    Start[Start WhatsApp Connection] --> InitDb[Initialize SQLite DB]
    InitDb --> Connect[Establish Socket Connection]
    
    Connect -->|Active| Running[Listening for Call Events]
    Running -->|Call Offer Received| ExceptionCheck{Is Sender Whitelisted?}
    
    ExceptionCheck -->|Yes| Ring[Allow Phone to Ring]
    ExceptionCheck -->|No| Reject[Reject Call & Send Auto-Reply]
    
    Connect -->|Disconnected| CheckReason{Disconnect Reason}
    CheckReason -->|User Logged Out| Logout[Remove Session from DB & Close DB Connection]
    CheckReason -->|Network Failure| ReconnectDelays{Attempts < 5?}
    
    ReconnectDelays -->|Yes| Delay[Wait 5s, 10s, 15s, 20s, 25s] --> Connect
    ReconnectDelays -->|No| Fail[Close Connection & Exit Retries]
```

---

## 📄 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.
