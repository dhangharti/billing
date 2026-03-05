import express from "express";
import { createServer as createViteServer } from "vite";
import Database from "better-sqlite3";
import path from "path";

const db = new Database("ledger.db");

// Initialize Database
db.exec(`
  CREATE TABLE IF NOT EXISTS vendors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE,
    address TEXT,
    vat_pan TEXT,
    contact TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date_ad TEXT,
    date_bs TEXT,
    type TEXT, -- 'income' or 'expense'
    category TEXT,
    amount REAL,
    description TEXT,
    vendor_id INTEGER,
    bill_url TEXT,
    bill_data TEXT,
    bill_type TEXT, -- 'VAT' or 'PAN'
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(vendor_id) REFERENCES vendors(id)
  );

  CREATE TABLE IF NOT EXISTS transaction_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    transaction_id INTEGER,
    name TEXT,
    quantity REAL,
    unit_price REAL,
    total REAL,
    FOREIGN KEY(transaction_id) REFERENCES transactions(id)
  );

  CREATE TABLE IF NOT EXISTS inventory (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE,
    sku TEXT UNIQUE,
    quantity REAL DEFAULT 0,
    price REAL,
    category TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS quotes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_name TEXT,
    items TEXT, -- JSON string
    total REAL,
    status TEXT DEFAULT 'pending',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

// Migration: Add missing columns if they don't exist
const tableInfo = db.prepare("PRAGMA table_info(transactions)").all() as any[];
const columns = tableInfo.map(c => c.name);

if (!columns.includes('date_ad')) {
  try {
    db.exec("ALTER TABLE transactions ADD COLUMN date_ad TEXT");
    db.exec("ALTER TABLE transactions ADD COLUMN date_bs TEXT");
    db.exec("ALTER TABLE transactions ADD COLUMN vendor_id INTEGER");
    db.exec("ALTER TABLE transactions ADD COLUMN bill_data TEXT");
    db.exec("ALTER TABLE transactions ADD COLUMN bill_type TEXT");
  } catch (e) {
    console.error("Migration failed, recreating table...");
    db.exec("DROP TABLE transactions");
    db.exec(`
      CREATE TABLE transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date_ad TEXT,
        date_bs TEXT,
        type TEXT,
        category TEXT,
        amount REAL,
        description TEXT,
        vendor_id INTEGER,
        bill_url TEXT,
        bill_data TEXT,
        bill_type TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(vendor_id) REFERENCES vendors(id)
      )
    `);
  }
} else {
  if (!columns.includes('bill_data')) {
    db.exec("ALTER TABLE transactions ADD COLUMN bill_data TEXT");
  }
  if (!columns.includes('bill_type')) {
    db.exec("ALTER TABLE transactions ADD COLUMN bill_type TEXT");
  }
}


async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ limit: '50mb', extended: true }));

  // --- Vendor Routes ---
  app.get("/api/vendors", (req, res) => {
    const rows = db.prepare("SELECT * FROM vendors ORDER BY name ASC").all();
    res.json(rows);
  });

  // --- Transaction Routes ---
  app.get("/api/transactions", (req, res) => {
    try {
      const transactions = db.prepare(`
        SELECT t.*, v.name as vendor_name 
        FROM transactions t 
        LEFT JOIN vendors v ON t.vendor_id = v.id 
        ORDER BY t.date_ad DESC
      `).all();

      const rows = transactions.map(t => {
        const items = db.prepare("SELECT * FROM transaction_items WHERE transaction_id = ?").all(t.id);
        return { ...t, items };
      });

      res.json(rows);
    } catch (error) {
      console.error("Fetch Transactions Error:", error);
      res.status(500).json({ error: "Failed to fetch transactions" });
    }
  });

  app.post("/api/transactions", (req, res) => {
    try {
      const { date_ad, date_bs, type, category, amount, description, vendor, items, bill_url, bill_data, bill_type } = req.body;
      
      if (!vendor || !vendor.name) {
        return res.status(400).json({ error: "Vendor name is required" });
      }

      const transaction = db.transaction(() => {
        // 1. Handle Vendor
        let vendorId;
        const existingVendor = db.prepare("SELECT id FROM vendors WHERE name = ?").get(vendor.name);
        if (existingVendor) {
          vendorId = existingVendor.id;
          // Update vendor info if provided
          db.prepare("UPDATE vendors SET address = ?, vat_pan = ?, contact = ? WHERE id = ?")
            .run(vendor.address || null, vendor.vat_pan || null, vendor.contact || null, vendorId);
        } else {
          const info = db.prepare("INSERT INTO vendors (name, address, vat_pan, contact) VALUES (?, ?, ?, ?)")
            .run(vendor.name, vendor.address || null, vendor.vat_pan || null, vendor.contact || null);
          vendorId = info.lastInsertRowid;
        }

        // 2. Insert Transaction
        const tInfo = db.prepare(`
          INSERT INTO transactions (date_ad, date_bs, type, category, amount, description, vendor_id, bill_url, bill_data, bill_type)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          date_ad || new Date().toISOString().split('T')[0], 
          date_bs || '', 
          type, 
          category, 
          amount, 
          description || '', 
          vendorId, 
          bill_url || null,
          bill_data || null,
          bill_type || 'PAN'
        );
        const transactionId = tInfo.lastInsertRowid;

        // 3. Insert Items and Update Inventory
        if (items && Array.isArray(items)) {
          for (const item of items) {
            if (!item.name) continue;
            
            db.prepare("INSERT INTO transaction_items (transaction_id, name, quantity, unit_price, total) VALUES (?, ?, ?, ?, ?)")
              .run(transactionId, item.name, item.quantity || 0, item.unit_price || 0, item.total || 0);
            
            if (type === 'expense') {
              // Add to inventory
              const sku = item.sku || `SKU-${item.name.substring(0,3).toUpperCase()}-${Math.floor(Math.random() * 1000)}`;
              db.prepare(`
                INSERT INTO inventory (name, sku, quantity, price, category)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(name) DO UPDATE SET
                  quantity = quantity + excluded.quantity,
                  price = excluded.price,
                  updated_at = CURRENT_TIMESTAMP
              `).run(item.name, sku, item.quantity || 0, item.unit_price || 0, category);
            }
          }
        }
        return transactionId;
      });

      const id = transaction();
      res.json({ id });
    } catch (error) {
      console.error("Transaction Error:", error);
      res.status(500).json({ error: error instanceof Error ? error.message : "Internal Server Error" });
    }
  });

  // --- Inventory Routes ---
  app.get("/api/inventory", (req, res) => {
    const rows = db.prepare("SELECT * FROM inventory").all();
    res.json(rows);
  });

  // --- Quote Routes ---
  app.get("/api/quotes", (req, res) => {
    const rows = db.prepare("SELECT * FROM quotes ORDER BY created_at DESC").all();
    res.json(rows);
  });

  app.post("/api/quotes", (req, res) => {
    const { client_name, items, total } = req.body;
    
    const quoteTx = db.transaction(() => {
      const info = db.prepare(`
        INSERT INTO quotes (client_name, items, total)
        VALUES (?, ?, ?)
      `).run(client_name, JSON.stringify(items), total);
      
      // Inventory Checkout
      if (items && Array.isArray(items)) {
        for (const item of items) {
          db.prepare("UPDATE inventory SET quantity = quantity - ? WHERE name = ?")
            .run(item.qty, item.name);
        }
      }
      return info.lastInsertRowid;
    });

    const id = quoteTx();
    res.json({ id });
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static("dist"));
    app.get("*", (req, res) => {
      res.sendFile(path.resolve("dist/index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
