// Proxy serveur sécurisé pour Gemini (Vision photo + Transcription audio)
// La clé API reste uniquement dans la variable d'environnement Vercel GEMINI_API_KEY
// et n'apparaît jamais sur GitHub ni dans le navigateur.

const GEMINI_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash'
];

const VISION_PROMPT = [
  'Tu es un assistant pharmacien en Algérie.',
  'Identifie tous les médicaments ou produits de parapharmacie visibles sur cette photo (boîte, flacon, tube ou plaquette).',
  'Réponds UNIQUEMENT en JSON valide selon ce schéma exact :',
  '{"products":[{"nom":"nom commercial principal sans dosage","dci":"principe actif si visible sinon vide","dosage":"ex: 1000MG ou 500MG sinon vide","forme":"ex: COMPRIME sinon vide","categorie":"med ou para"}]}',
  'Si aucun produit n est lisible, renvoie {"products":[]}.'
].join(' ');

const AUDIO_PROMPT = [
  'Tu es un assistant pharmacien en Algérie.',
  'Transcris uniquement le nom du médicament ou produit de parapharmacie et son dosage prononcé dans cet audio (français ou algérien).',
  'Exemples de sorties attendues : "Doliprane 1000mg", "Amoclan 1g", "Exforge 10 160", "Athyrozol 5mg", "Pampers".',
  'Réponds UNIQUEMENT par le nom et dosage, sans aucune phrase ni ponctuation.',
  'Si aucun mot n est audible, réponds une chaîne vide.'
].join(' ');

function buildGeminiEndpoints(model, apiKey) {
  const k = encodeURIComponent(apiKey);
  return [
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${k}`,
    `https://aiplatform.googleapis.com/v1beta1/publishers/google/models/${model}:generateContent?key=${k}`
  ];
}

async function callGeminiWithFallback(body, apiKey) {
  let lastErr = 'Erreur Gemini inconnue.';
  let lastStatus = 502;

  for (const model of GEMINI_MODELS) {
    const endpoints = buildGeminiEndpoints(model, apiKey);
    for (let eIdx = 0; eIdx < endpoints.length; eIdx++) {
      const res = await fetch(endpoints[eIdx], {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });

      if (res.ok) {
        return await res.json();
      }

      lastStatus = res.status;
      let msg = `HTTP ${res.status}`;
      try {
        const errJson = await res.json();
        if (errJson && errJson.error && errJson.error.message) {
          msg = errJson.error.message;
        }
      } catch {}
      lastErr = msg;

      // Si AI Studio rejette la clé (401/403 ou 400 sur clé AQ.), tenter l'endpoint Vertex Express
      if ((res.status === 401 || res.status === 403 || (res.status === 400 && apiKey.startsWith('AQ.'))) && eIdx === 0) {
        continue;
      }

      // Modèle indisponible ou quota atteint sur ce modèle -> modèle suivant
      if (res.status === 404 || res.status === 429) {
        break;
      }

      // Autre erreur bloquante
      const err = new Error(lastErr);
      err.status = lastStatus;
      throw err;
    }
  }

  const err = new Error(lastErr);
  err.status = lastStatus;
  throw err;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
  const expectedPin = String(process.env.APP_PIN || '1234').trim();

  if (req.method === 'GET') {
    return res.status(200).json({ configured: apiKey.length > 10 });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Méthode non autorisée.' });
  }

  const reqPin = String(req.headers['x-app-pin'] || '').trim();
  if (!reqPin || reqPin !== expectedPin) {
    return res.status(401).json({ error: 'Accès non autorisé.' });
  }

  if (apiKey.length <= 10) {
    return res.status(503).json({ error: 'Clé Gemini non configurée sur le serveur Vercel (GEMINI_API_KEY).' });
  }

  let payload = req.body;
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload);
    } catch {
      return res.status(400).json({ error: 'JSON invalide.' });
    }
  }

  const action = payload && payload.action;
  const data = payload && typeof payload.data === 'string' ? payload.data.trim() : '';

  if (!data || data.length > 6_000_000) {
    return res.status(400).json({ error: 'Données média manquantes ou trop volumineuses.' });
  }

  try {
    if (action === 'vision') {
      const body = {
        contents: [{
          parts: [
            { text: VISION_PROMPT },
            { inline_data: { mime_type: 'image/jpeg', data } }
          ]
        }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json'
        }
      };

      const json = await callGeminiWithFallback(body, apiKey);
      const rawText = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const cleanedJson = rawText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
      const parsed = JSON.parse(cleanedJson || '{"products":[]}');
      const products = Array.isArray(parsed.products) ? parsed.products : [];
      return res.status(200).json({ products });
    }

    if (action === 'audio') {
      const cleanMime = String(payload.mimeType || 'audio/mp4').split(';')[0].trim();
      const body = {
        contents: [{
          parts: [
            { text: AUDIO_PROMPT },
            { inline_data: { mime_type: cleanMime, data } }
          ]
        }],
        generationConfig: { temperature: 0 }
      };

      const json = await callGeminiWithFallback(body, apiKey);
      const text = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      return res.status(200).json({ text });
    }

    return res.status(400).json({ error: 'Action invalide.' });
  } catch (err) {
    const status = err && err.status && err.status >= 400 && err.status < 600 ? err.status : 502;
    return res.status(status).json({ error: err && err.message ? err.message : 'Erreur Gemini.' });
  }
};
