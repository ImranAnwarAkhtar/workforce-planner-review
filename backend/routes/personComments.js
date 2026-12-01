const { Router } = require('express');
const pool       = require('../db/pool');
const sgMail     = require('@sendgrid/mail');
const { requireAuth } = require('../middleware/auth');

const router = Router();

// Extract @Name mentions from comment body, resolve to users, and email them.
async function notifyMentions(body, commenterName, personName) {
  const apiKey = process.env.SENDGRID_API_KEY;
  const from   = process.env.SENDGRID_FROM || 'noreply@equinix.com';
  if (!apiKey) return;

  // Match @Word, @First Last, @First Last Third (up to 3 words after @)
  const mentionRegex = /@([\w]+(?:\s[\w]+(?:\s[\w]+)?)?)/g;
  const candidateNames = new Set();
  let m;
  while ((m = mentionRegex.exec(body)) !== null) {
    const full = m[1].trim();
    candidateNames.add(full.toLowerCase());
    // Also try first word alone in case "@John Smith" was typed for a user named "John"
    const first = full.split(' ')[0];
    if (first !== full) candidateNames.add(first.toLowerCase());
  }
  if (candidateNames.size === 0) return;

  const { rows: users } = await pool.query(
    `SELECT name, email FROM users
     WHERE LOWER(name) = ANY($1) AND email IS NOT NULL AND email <> '' AND is_active = TRUE`,
    [Array.from(candidateNames)]
  );
  if (!users.length) return;

  sgMail.setApiKey(apiKey);
  const text = [
    `${commenterName} mentioned you in a note about ${personName}.`,
    '',
    `"${body.trim()}"`,
    '',
    'Log in to the GDC Workforce Planner to view.',
    '',
    'GDC Workforce Planner — automated notification',
  ].join('\n');

  await Promise.all(
    users.map(u =>
      sgMail.send({
        to: u.email,
        from,
        subject: `[GDC] ${commenterName} mentioned you in a note`,
        text,
      }).catch(err => console.error('Mention email error:', err?.message))
    )
  );
}

// GET /api/person-comments?person_id=X
router.get('/', requireAuth, async (req, res) => {
  const { person_id } = req.query;
  if (!person_id) return res.status(400).json({ error: 'person_id required' });
  const { rows } = await pool.query(
    `SELECT id, person_id, user_name, user_role, body, created_at
     FROM person_comments WHERE person_id = $1 ORDER BY created_at ASC`,
    [parseInt(person_id, 10)]
  );
  res.json({ data: rows });
});

// POST /api/person-comments
// Body: { person_id, body }
router.post('/', requireAuth, async (req, res) => {
  const { person_id, body } = req.body;
  if (!body?.trim()) return res.status(400).json({ error: 'body required' });
  if (!person_id)    return res.status(400).json({ error: 'person_id required' });
  const { rows: [person] } = await pool.query('SELECT id FROM people WHERE id = $1', [parseInt(person_id, 10)]);
  if (!person) return res.status(404).json({ error: 'Person not found' });
  const { rows: [row] } = await pool.query(
    `INSERT INTO person_comments (person_id, user_name, user_role, body)
     VALUES ($1, $2, $3, $4) RETURNING id, person_id, user_name, user_role, body, created_at`,
    [parseInt(person_id, 10), req.user.name, req.user.role ?? null, body.trim()]
  );
  res.status(201).json({ data: row });

  // Fire-and-forget: notify @-mentioned users by email
  const { rows: [personRow] } = await pool.query('SELECT name FROM people WHERE id = $1', [parseInt(person_id, 10)]);
  notifyMentions(body.trim(), req.user.name, personRow?.name ?? 'a team member').catch(() => {});
});

module.exports = router;
