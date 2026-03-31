import type { APIRoute } from 'astro';
import postgres from 'postgres';
import { createHmac, scryptSync, randomBytes } from 'node:crypto';

const sql = postgres(import.meta.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/cooklikeyourmom');
const SECRET = import.meta.env.AUTH_SECRET || 'dev-secret-change-me';
const OPENROUTER_KEY = import.meta.env.OPENROUTER_API_KEY || '';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const MODEL_LITE = 'google/gemini-2.5-flash-lite';
const MODEL_SMART = 'google/gemini-2.5-flash';

// --- DB ---

let dbReady = false;
async function initDb() {
  if (dbReady) return;
  await sql`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      location TEXT DEFAULT '',
      dietary TEXT DEFAULT '',
      pantry JSONB DEFAULT '[]'::jsonb,
      cookware JSONB DEFAULT '[]'::jsonb,
      unit_system TEXT DEFAULT 'metric',
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`;
  await sql`
    CREATE TABLE IF NOT EXISTS recipes (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL DEFAULT 'Untitled',
      original_input TEXT DEFAULT '',
      input_type TEXT DEFAULT 'text',
      versions JSONB DEFAULT '[]'::jsonb,
      current_version INTEGER DEFAULT 0,
      grocery_mode BOOLEAN DEFAULT true,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`;
  await sql`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id SERIAL PRIMARY KEY,
      recipe_id INTEGER REFERENCES recipes(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      version_created INTEGER,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`;
  dbReady = true;
}

// --- Auth helpers ---

function hashPassword(pw: string): string {
  const salt = randomBytes(16).toString('hex');
  return salt + ':' + scryptSync(pw, salt, 64).toString('hex');
}

function verifyPassword(pw: string, stored: string): boolean {
  const [salt, hash] = stored.split(':');
  return scryptSync(pw, salt!, 64).toString('hex') === hash;
}

function signToken(userId: number): string {
  const payload = Buffer.from(JSON.stringify({ id: userId, exp: Date.now() + 7 * 86400000 })).toString('base64url');
  const sig = createHmac('sha256', SECRET).update(payload).digest('base64url');
  return payload + '.' + sig;
}

function verifyToken(token: string): { id: number } | null {
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  if (createHmac('sha256', SECRET).update(payload).digest('base64url') !== sig) return null;
  try {
    const d = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return d.exp > Date.now() ? { id: d.id } : null;
  } catch { return null; }
}

async function getUser(req: Request) {
  const auth = req.headers.get('authorization');
  if (!auth?.startsWith('Bearer ')) return null;
  const parsed = verifyToken(auth.slice(7));
  if (!parsed) return null;
  const rows = await sql`SELECT * FROM users WHERE id = ${parsed.id}`;
  return rows[0] || null;
}

// --- Helpers ---

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

function extractJSON(text: string) {
  try { return JSON.parse(text); } catch {}
  const m = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (m) try { return JSON.parse(m[1]!); } catch {}
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) try { return JSON.parse(text.slice(first, last + 1)); } catch {}
  throw new Error('Failed to parse LLM JSON response');
}

async function callLLM(model: string, messages: unknown[]) {
  if (!OPENROUTER_KEY) throw new Error('OPENROUTER_API_KEY not set');
  const res = await fetch(OPENROUTER_URL, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${OPENROUTER_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages }),
  });
  if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.choices[0].message.content;
}

// --- LLM Prompts ---

const RECIPE_JSON_SCHEMA = `{
  "name": "Recipe Name",
  "servings": 4,
  "ingredients": [
    { "name": "English Name", "localName": "Local language name", "amount": 500, "unit": "g", "inPantry": false }
  ],
  "steps": [
    { "text": "Instruction text with specific times and temps.", "timers": [{ "label": "Timer label", "seconds": 300 }] }
  ],
  "notes": "Brief adaptation notes"
}`;

function asArray(v: any): string[] {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') { try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch {} }
  return [];
}

function profileContext(user: any) {
  const pantry = asArray(user.pantry).join(', ') || 'none listed';
  const cookware = asArray(user.cookware).join(', ') || 'none listed';
  return `Location: ${user.location || 'not set'}
Available ingredients: ${pantry}
Available cookware: ${cookware}
Dietary restrictions: ${user.dietary || 'none'}`;
}

function adaptSystemPrompt(user: any, groceryMode: boolean) {
  return `You are a culinary expert who adapts recipes for people living abroad. Given a recipe and user context, adapt it to fit their situation.

User context:
${profileContext(user)}
Grocery mode: ${groceryMode ? 'Willing to buy groceries. Use any locally available ingredients.' : 'Stick to what the user has. Only use ingredients from their pantry list.'}

Rules:
- Freely rework the recipe to fit constraints while staying close to the original dish
- Substitute foreign ingredients with locally available alternatives that fit the recipe context
- If no reasonable substitute exists, set localName to "no local equivalent - check import stores"
- Adapt techniques to available cookware (no oven? use stovetop)
- Apply dietary restrictions
- Fill vague instructions with specific times, temperatures, quantities. Weave naturally into text.
- Be telegraphic in step text but unambiguous about measurements
- Include timers (with seconds) for any step requiring waiting or timed cooking
- Show each ingredient in English and the local language of the user's location
- Set inPantry to true for items in the user's pantry list, false otherwise
- All amounts must be numeric

Respond with ONLY valid JSON in this exact format:
${RECIPE_JSON_SCHEMA}`;
}

// --- Handler ---

const handler: APIRoute = async ({ request, params }) => {
  await initDb();
  const s = ((params.path as string) || '').split('/').filter(Boolean);
  const method = request.method;

  // --- Auth routes (public) ---

  if (s[0] === 'auth' && s[1] === 'register' && method === 'POST') {
    const { username, password } = await request.json();
    if (!username || !password || password.length < 4) return json({ error: 'Username and password (4+ chars) required' }, 400);
    const existing = await sql`SELECT id FROM users WHERE username = ${username}`;
    if (existing.length) return json({ error: 'Username taken' }, 409);
    const rows = await sql`INSERT INTO users (username, password_hash) VALUES (${username}, ${hashPassword(password)}) RETURNING id`;
    return json({ token: signToken(rows[0]!.id) });
  }

  if (s[0] === 'auth' && s[1] === 'login' && method === 'POST') {
    const { username, password } = await request.json();
    const rows = await sql`SELECT * FROM users WHERE username = ${username}`;
    if (!rows.length || !verifyPassword(password, rows[0]!.password_hash)) return json({ error: 'Invalid credentials' }, 401);
    return json({ token: signToken(rows[0]!.id) });
  }

  // --- Protected routes ---

  const user = await getUser(request);
  if (!user) return json({ error: 'Unauthorized' }, 401);

  // Profile
  if (s[0] === 'profile' && !s[1]) {
    if (method === 'GET') {
      return json({ location: user.location, dietary: user.dietary, pantry: asArray(user.pantry), cookware: asArray(user.cookware), unit_system: user.unit_system, username: user.username });
    }
    if (method === 'PUT') {
      const body = await request.json();
      if (body.location !== undefined) await sql`UPDATE users SET location = ${body.location} WHERE id = ${user.id}`;
      if (body.dietary !== undefined) await sql`UPDATE users SET dietary = ${body.dietary} WHERE id = ${user.id}`;
      if (body.unit_system !== undefined) await sql`UPDATE users SET unit_system = ${body.unit_system} WHERE id = ${user.id}`;
      if (body.pantry !== undefined) await sql`UPDATE users SET pantry = ${body.pantry} WHERE id = ${user.id}`;
      if (body.cookware !== undefined) await sql`UPDATE users SET cookware = ${body.cookware} WHERE id = ${user.id}`;
      return json({ ok: true });
    }
  }

  // Pantry parse (photos/text -> items)
  if (s[0] === 'profile' && s[1] === 'pantry' && s[2] === 'parse' && method === 'POST') {
    const body = await request.json();
    const content: unknown[] = [];
    content.push({ type: 'text', text: 'Identify all food ingredients and cookware in the following input. Categorize each as "ingredient" or "cookware". Respond with ONLY valid JSON: { "ingredients": ["item1"], "cookware": ["item1"] }' });
    if (body.text) content.push({ type: 'text', text: body.text });
    if (body.photos?.length) {
      for (const photo of body.photos.slice(0, 4)) {
        content.push({ type: 'image_url', image_url: { url: photo.startsWith('data:') ? photo : `data:image/jpeg;base64,${photo}` } });
      }
    }
    try {
      const raw = await callLLM(MODEL_LITE, [{ role: 'user', content }]);
      return json(extractJSON(raw));
    } catch (e: any) {
      return json({ error: e.message }, 502);
    }
  }

  // Recipes list
  if (s[0] === 'recipes' && !s[1] && method === 'GET') {
    const url = new URL(request.url);
    const search = url.searchParams.get('search') || '';
    let rows;
    if (search) {
      const pattern = `%${search}%`;
      rows = await sql`SELECT id, name, input_type, current_version, grocery_mode, created_at, updated_at,
        (versions->current_version->>'servings')::int as servings
        FROM recipes WHERE user_id = ${user.id}
        AND (name ILIKE ${pattern} OR versions::text ILIKE ${pattern})
        ORDER BY updated_at DESC`;
    } else {
      rows = await sql`SELECT id, name, input_type, current_version, grocery_mode, created_at, updated_at,
        (versions->current_version->>'servings')::int as servings
        FROM recipes WHERE user_id = ${user.id} ORDER BY updated_at DESC`;
    }
    return json(rows);
  }

  // Create recipe
  if (s[0] === 'recipes' && !s[1] && method === 'POST') {
    const body = await request.json();
    const { type, content, groceryMode = true } = body;
    if (!type || !content) return json({ error: 'type and content required' }, 400);

    let recipeInput = content;
    const messages: any[] = [];

    try {
      if (type === 'url') {
        const res = await fetch(content, { headers: { 'User-Agent': 'Mozilla/5.0 CookLikeYourMom/1.0' } });
        if (!res.ok) return json({ error: `Could not fetch URL (${res.status})` }, 400);
        const html = await res.text();
        recipeInput = html.slice(0, 50000);
        messages.push(
          { role: 'system', content: adaptSystemPrompt(user, groceryMode) },
          { role: 'user', content: `Extract the recipe from this webpage HTML and adapt it:\n\n${recipeInput}` }
        );
      } else if (type === 'audio') {
        const format = body.format || 'webm';
        messages.push(
          { role: 'system', content: adaptSystemPrompt(user, groceryMode) },
          { role: 'user', content: [
            { type: 'text', text: 'Extract the recipe from this audio recording. It may be informal with side comments. Fill in missing details (timings, temperatures, quantities). Then adapt the recipe.' },
            { type: 'input_audio', input_audio: { data: content, format } },
          ]}
        );
      } else {
        messages.push(
          { role: 'system', content: adaptSystemPrompt(user, groceryMode) },
          { role: 'user', content: `Adapt this recipe:\n\n${content}` }
        );
      }

      const model = type === 'audio' ? MODEL_SMART : MODEL_LITE;
      const raw = await callLLM(model, messages);
      const recipe = extractJSON(raw);

      const version = {
        ...recipe,
        version: 0,
        createdAt: new Date().toISOString(),
      };

      const rows = await sql`INSERT INTO recipes (user_id, name, original_input, input_type, versions, grocery_mode)
        VALUES (${user.id}, ${recipe.name || 'Untitled'}, ${typeof content === 'string' ? content.slice(0, 10000) : '[audio]'}, ${type}, ${[version]}, ${groceryMode})
        RETURNING *`;

      return json(rows[0]);
    } catch (e: any) {
      return json({ error: e.message }, 502);
    }
  }

  // Single recipe
  if (s[0] === 'recipes' && s[1] && !s[2]) {
    const id = parseInt(s[1]!);
    if (method === 'GET') {
      const rows = await sql`SELECT * FROM recipes WHERE id = ${id} AND user_id = ${user.id}`;
      if (!rows.length) return json({ error: 'Not found' }, 404);
      const msgs = await sql`SELECT * FROM chat_messages WHERE recipe_id = ${id} ORDER BY created_at`;
      return json({ ...rows[0], chat: msgs });
    }
    if (method === 'PUT') {
      const body = await request.json();
      if (body.current_version !== undefined) {
        await sql`UPDATE recipes SET current_version = ${body.current_version}, updated_at = NOW() WHERE id = ${id} AND user_id = ${user.id}`;
      }
      return json({ ok: true });
    }
    if (method === 'DELETE') {
      await sql`DELETE FROM recipes WHERE id = ${id} AND user_id = ${user.id}`;
      return json({ ok: true });
    }
  }

  // Recipe chat
  if (s[0] === 'recipes' && s[1] && s[2] === 'chat' && method === 'POST') {
    const id = parseInt(s[1]!);
    const { message } = await request.json();
    if (!message) return json({ error: 'message required' }, 400);

    const rows = await sql`SELECT * FROM recipes WHERE id = ${id} AND user_id = ${user.id}`;
    if (!rows.length) return json({ error: 'Not found' }, 404);
    const recipe = rows[0]!;
    const currentVer = (recipe.versions as any[])[recipe.current_version];
    const chatHistory = await sql`SELECT role, content FROM chat_messages WHERE recipe_id = ${id} ORDER BY created_at`;

    const messages: any[] = [
      { role: 'system', content: `You modify recipes based on user requests. The user's context:\n${profileContext(user)}\n\nCurrent recipe:\n${JSON.stringify(currentVer, null, 2)}\n\nModify the recipe per the user's request. Respond with ONLY the full updated recipe JSON:\n${RECIPE_JSON_SCHEMA}` },
    ];
    for (const m of chatHistory) messages.push({ role: m.role, content: m.content });
    messages.push({ role: 'user', content: message });

    try {
      const raw = await callLLM(MODEL_SMART, messages);
      const updated = extractJSON(raw);
      const versions = recipe.versions as any[];
      const newVersion = { ...updated, version: versions.length, createdAt: new Date().toISOString() };
      versions.push(newVersion);

      await sql`UPDATE recipes SET versions = ${versions}, current_version = ${versions.length - 1}, name = ${updated.name || recipe.name}, updated_at = NOW() WHERE id = ${id}`;
      await sql`INSERT INTO chat_messages (recipe_id, role, content, version_created) VALUES (${id}, 'user', ${message}, NULL)`;
      await sql`INSERT INTO chat_messages (recipe_id, role, content, version_created) VALUES (${id}, 'assistant', ${`Updated recipe (v${versions.length - 1}): ${updated.notes || 'Changes applied.'}`}, ${versions.length - 1})`;

      return json({ recipe: { ...recipe, versions, current_version: versions.length - 1 }, version: newVersion });
    } catch (e: any) {
      return json({ error: e.message }, 502);
    }
  }

  // Relocalize
  if (s[0] === 'recipes' && s[1] && s[2] === 'relocalize' && method === 'POST') {
    const id = parseInt(s[1]!);
    const rows = await sql`SELECT * FROM recipes WHERE id = ${id} AND user_id = ${user.id}`;
    if (!rows.length) return json({ error: 'Not found' }, 404);
    const recipe = rows[0]!;
    const currentVer = (recipe.versions as any[])[recipe.current_version];

    // Refresh user data
    const freshUser = (await sql`SELECT * FROM users WHERE id = ${user.id}`)[0]!;

    try {
      const raw = await callLLM(MODEL_LITE, [
        { role: 'system', content: adaptSystemPrompt(freshUser, recipe.grocery_mode) },
        { role: 'user', content: `Re-adapt this recipe for my current location and available items:\n\n${JSON.stringify(currentVer, null, 2)}` },
      ]);
      const updated = extractJSON(raw);

      // Save as new recipe entry
      const newVersion = { ...updated, version: 0, createdAt: new Date().toISOString() };
      const newRows = await sql`INSERT INTO recipes (user_id, name, original_input, input_type, versions, grocery_mode)
        VALUES (${user.id}, ${updated.name + ' (re-localized)'}, ${recipe.original_input}, ${recipe.input_type}, ${[newVersion]}, ${recipe.grocery_mode})
        RETURNING *`;

      return json(newRows[0]);
    } catch (e: any) {
      return json({ error: e.message }, 502);
    }
  }

  // Revert version
  if (s[0] === 'recipes' && s[1] && s[2] === 'revert' && s[3] && method === 'POST') {
    const id = parseInt(s[1]!);
    const ver = parseInt(s[3]!);
    const rows = await sql`SELECT * FROM recipes WHERE id = ${id} AND user_id = ${user.id}`;
    if (!rows.length) return json({ error: 'Not found' }, 404);
    if (ver < 0 || ver >= (rows[0]!.versions as any[]).length) return json({ error: 'Invalid version' }, 400);
    await sql`UPDATE recipes SET current_version = ${ver}, updated_at = NOW() WHERE id = ${id}`;
    return json({ ok: true });
  }

  // Scrape URL (helper)
  if (s[0] === 'scrape' && method === 'POST') {
    const { url } = await request.json();
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 CookLikeYourMom/1.0' } });
      const text = await res.text();
      return json({ content: text.slice(0, 50000) });
    } catch (e: any) {
      return json({ error: e.message }, 502);
    }
  }

  return json({ error: 'Not found' }, 404);
};

export const GET = handler;
export const POST = handler;
export const PUT = handler;
export const DELETE = handler;
