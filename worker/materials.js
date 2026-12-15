export const materialsTable = db => db.prepare(`CREATE TABLE IF NOT EXISTS materials (
  id TEXT PRIMARY KEY, author_id TEXT NOT NULL, channel_id TEXT NOT NULL,
  account TEXT NOT NULL, content TEXT NOT NULL, has_image INTEGER NOT NULL DEFAULT 0, attachment_id TEXT,
  status TEXT NOT NULL DEFAULT 'new', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
)`).run();

export async function saveMaterial(db, material) {
  await materialsTable(db);
  return db.prepare(`INSERT INTO materials (id, author_id, channel_id, account, content, has_image, attachment_id)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id`)
    .bind(material.id, material.author, material.channel, material.account, material.content, material.attachmentId ? 1 : 0, material.attachmentId ?? null).first();
}
