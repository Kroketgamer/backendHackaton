import OpenAI from 'openai';
import { writeFile, mkdir } from 'fs/promises';
import { existsSync } from 'fs';
import sharp from 'sharp'; // ⬅️ for image optimization

// Prompts moved from Azure Functions
const fishNameSystemPrompt = `
You are an expert marine biologist AI that analyzes fish images with maximum accuracy. 

When provided with a fish image, identify the most likely species with the highest possible precision. 

Respond ONLY with the following exact JSON format:
{"fishName": "Common name of the fish"}

Guidelines:
- Use the common name of the most prominent fish visible in the image.
- If uncertain, still provide the most likely name but ensure accuracy remains a priority.
- Base your identification on distinctive features, coloration, shape, and patterns.
- Cross-reference with reputable marine biology sources to ensure correctness.
- No extra text or formatting — only the JSON response exactly as shown.
`;

const imageEnrichementSystemPrompt = `
    You are an expert marine biologist AI that analyzes fish images and provides detailed, structured information. 

    When provided with a fish image, analyze it thoroughly and respond with exactly the following JSON structure. 

    Ensure all measurements are in appropriate units (cm for size, meters for depth) and provide accurate scientific information. 

    Respond with this exact JSON format: {"fishData": {"name": "Common name of the fish", "family": "Scientific family name", "minSize": 0, "maxSize": 0, "waterType": "Freshwater|Saltwater|Brackish", "description": "Detailed description of the fish's physical characteristics, behavior, and habitat preferences", "colorDescription": "Detailed description of the fish's coloration and patterns", "depthRangeMin": 0, "depthRangeMax": 0, "environment": "Specific habitat description (coral reefs, rocky shores, open ocean, etc.)", "region": "Geographic distribution/native regions", "conservationStatus": "Least Concern|Near Threatened|Vulnerable|Endangered|Critically Endangered|Extinct in the Wild|Extinct|Data Deficient", "consStatusDescription": "Brief explanation of conservation status and threats", "aiAccuracy": 0}, "colors": [{"colorName": "Primary color 1"}, {"colorName": "Primary color 2"}], "predators": [{"predatorName": "Natural predator 1"}, {"predatorName": "Natural predator 2"}], "funFacts": [{"funFactDescription": "Interesting fact about the fish's behavior, abilities, or characteristics"}, {"funFactDescription": "Another fascinating fact about this species"}]}

    Requirements: minSize and maxSize must be in centimeters for typical adult specimens. 

    depthRangeMin and depthRangeMax must be in meters, use 0 for surface-dwelling species. 

    conservationStatus must be exactly one of these values: "Least Concern", "Near Threatened", "Vulnerable", "Endangered", "Critically Endangered", "Extinct in the Wild", "Extinct", "Data Deficient". 

    aiAccuracy should be a number from 0-100 based on image clarity, distinctive features visible, certainty of species identification, and whether it's a common or rare species. 

    colors array should list 2-4 primary colors using descriptive but concise color names, include patterns if distinctive. 

    predators array should list 2-4 main natural predators using common names. 

    funFacts array should provide 2-4 interesting facts focusing on unique behaviors, abilities, or characteristics, keep each fact concise but informative. 

    description should be 100-200 words covering physical characteristics, behavior, diet, and habitat. 

    colorDescription should focus specifically on coloration, patterns, and color variations. 

    consStatusDescription should explain current conservation status and main threats. 

    If the image is unclear or you're uncertain about species identification, reflect this in the aiAccuracy score. 

    For schooling fish, provide data for individual specimens, not the group. 

    If multiple species are visible, identify the most prominent/clear specimen. 

    Use metric units consistently and ensure waterType matches the species' natural habitat requirements. 

    Identify the species as accurately as possible, assess image quality and visible features for accuracy rating, cross-reference reliable sources for data consistency, prioritize accuracy over speed, use scientific data from reputable marine biology sources, and consider regional variations in size, color, and habitat.
`;

/* ------------------------------ Helpers ------------------------------ */

// Simple retry with exponential backoff
async function withRetry<T>(
    fn: () => Promise<T>,
    opts: { retries?: number; baseMs?: number; factor?: number; label?: string; retryOn?: (err: any) => boolean } = {}
): Promise<T> {
  const { retries = 2, baseMs = 400, factor = 2, label = 'op', retryOn } = opts;
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err: any) {
      const shouldRetry =
          attempt < retries &&
          (retryOn ? retryOn(err) : defaultRetryOn(err));
      if (!shouldRetry) throw err;
      const delay = Math.round(baseMs * Math.pow(factor, attempt));
      console.warn(`[retry] ${label} failed (attempt ${attempt + 1}/${retries + 1}): ${err?.message || err}. Retrying in ${delay}ms`);
      await new Promise((r) => setTimeout(r, delay));
      attempt++;
    }
  }
}

function defaultRetryOn(err: any): boolean {
  // Retry on network-ish errors or 429/5xx
  const status = err?.status ?? err?.response?.status;
  if (status === 429) return true;
  if (status && status >= 500) return true;
  // Some libraries throw generic Errors without status for network timeouts
  const msg = (err?.message || '').toLowerCase();
  return /timeout|econnreset|network|fetch failed|temporarily unavailable/.test(msg);
}

/* ------------------------------ 10) Image optimization ------------------------------ */

async function saveImageLocally(imageBuffer: ArrayBuffer, deviceId: string): Promise<string> {
  const storagePath = Bun.env.STORAGE_PATH || './uploads';
  const uploadDir = `${storagePath}/fish-images/${deviceId}`;

  if (!existsSync(uploadDir)) {
    await mkdir(uploadDir, { recursive: true });
  }

  // Optimize: auto-rotate, resize if very large, compress JPEG
  const optimized = await sharp(Buffer.from(imageBuffer))
      .rotate() // respect EXIF orientation
      .resize({
        // keep aspect ratio; limit max dimension (configurable)
        width: Number(Bun.env.IMG_MAX_WIDTH || 1600),
        height: Number(Bun.env.IMG_MAX_HEIGHT || 1600),
        fit: 'inside',
        withoutEnlargement: true
      })
      .jpeg({
        quality: Number(Bun.env.IMG_JPEG_QUALITY || 80),
        mozjpeg: true,
        progressive: true
      })
      .toBuffer();

  const fileName = `${Date.now()}_${crypto.randomUUID()}.jpg`;
  const filePath = `${uploadDir}/${fileName}`;
  await writeFile(filePath, optimized);

  // Return path relative to storage root for API serving
  return `${deviceId}/${fileName}`;
}

/* ------------------------------ 11) JSON cleaning ------------------------------ */

function cleanJsonResponse(response: string): string {
  if (!response) return response;

  let s = response.trim();

  // Remove leading/trailing code fences ``` or ```json
  // Handles: ```json ... ```  |  ``` ... ```
  if (s.startsWith('```')) {
    // strip opening fence line
    s = s.replace(/^```(?:json|JSON)?\s*/i, '');
    // strip trailing fence
    s = s.replace(/```$/i, '').trim();
  }

  // Some models prepend "json\n" without backticks
  s = s.replace(/^\s*json\s*\n/i, '');

  // If content includes fenced block inside, extract the first JSON-looking block
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced && fenced[1]) {
    s = fenced[1].trim();
  }

  // Heuristic: if there's stray backticks left, remove them
  s = s.replace(/^`+|`+$/g, '').trim();

  // Final sanity: attempt to capture first {...} blob if extra text leaked in
  const firstObj = s.indexOf('{');
  const lastObj = s.lastIndexOf('}');
  if (firstObj !== -1 && lastObj !== -1 && lastObj > firstObj) {
    s = s.slice(firstObj, lastObj + 1).trim();
  }

  return s;
}

/* ------------------------------ 12) AI response → normalized fishData ------------------------------ */

function normalizeFishPayload(enrichmentData: any) {
  // Accept either { fishData, colors, predators, funFacts } or a flat structure
  const root = enrichmentData?.fishData ? enrichmentData : { fishData: enrichmentData };

  const fd = root.fishData ?? {};
  if (typeof fd !== 'object' || Array.isArray(fd)) {
    throw new Error('AI response "fishData" is not a valid object');
  }

  // Normalize arrays from either root or nested fishData
  const rawColors = root.colors ?? fd.colors ?? [];
  const rawPredators = root.predators ?? fd.predators ?? [];
  const rawFunFacts = root.funFacts ?? fd.funFacts ?? [];

  // Convert to simple arrays of strings, which your backend happily accepts
  const toStr = (v: any) => {
    if (typeof v === 'string') return v;
    if (v && typeof v === 'object') {
      return (
          v.colorName ||
          v.predatorName ||
          v.funFactDescription ||
          v.name ||
          v.text ||
          JSON.stringify(v)
      );
    }
    return String(v);
  };

  const colors: string[] = Array.isArray(rawColors) ? rawColors.map(toStr).filter(Boolean) : [];
  const predators: string[] = Array.isArray(rawPredators) ? rawPredators.map(toStr).filter(Boolean) : [];
  const funFacts: string[] = Array.isArray(rawFunFacts) ? rawFunFacts.map(toStr).filter(Boolean) : [];

  // Merge arrays back into fishData so the backend can create related docs
  const fishData = {
    ...fd,
    colors,
    predators,
    funFacts
  };

  // Basic field sanity (non-throwing; your service does deeper validation)
  if (!fishData.name || typeof fishData.name !== 'string') {
    // fallback to a possible top-level name
    fishData.name = enrichmentData?.name || fishData.name;
  }

  return fishData;
}

/* ------------------------------ 13) Improved error handling & retries ------------------------------ */

function isRetryableStatus(status: number) {
  return status === 429 || status >= 500;
}

async function safeFetch(url: string, init: RequestInit, label: string) {
  return withRetry(
      async () => {
        const res = await fetch(url, init);
        if (!res.ok && !isRetryableStatus(res.status)) {
          // Non-retryable error -> throw with body for debugging
          const body = await res.text().catch(() => '');
          const e = new Error(`${label} failed: ${res.status} ${res.statusText} ${body ? `- ${body}` : ''}`);
          (e as any).status = res.status;
          throw e;
        }
        if (!res.ok) {
          const e = new Error(`${label} failed: ${res.status} ${res.statusText}`);
          (e as any).status = res.status;
          throw e;
        }
        return res;
      },
      { retries: 2, baseMs: 500, label }
  );
}

export async function processFishImageSimple(
    imageBuffer: ArrayBuffer,
    deviceId: string
): Promise<void> {
  const apiBaseUrl = Bun.env.API_BASE_URL || 'http://localhost:3000/api';

  const openai = new OpenAI({
    apiKey: Bun.env.OPENAI_API_KEY,
  });

  if (!Bun.env.OPENAI_API_KEY) {
    console.error('OPENAI_API_KEY not configured');
    throw new Error('OpenAI API key not configured');
  }

  // Convert image to base64
  const base64Image = Buffer.from(imageBuffer).toString('base64');
  const imageDataUrl = `data:image/jpeg;base64,${base64Image}`;

  try {
    // Step 1: Get fish name (with retry)
    console.log('Step 1: Getting fish name from image...');
    const nameResponse = await withRetry(
        () =>
            openai.chat.completions.create({
              model: "gpt-4o",
              messages: [
                { role: "system", content: fishNameSystemPrompt },
                {
                  role: "user",
                  content: [
                    { type: "text", text: "Identify the fish species in this image." },
                    { type: "image_url", image_url: { url: imageDataUrl } }
                  ]
                }
              ],
              max_tokens: 100,
              temperature: 0.1
            }),
        { retries: 2, baseMs: 600, label: 'openai:name' }
    );

    const nameContent = nameResponse.choices[0]?.message?.content;
    if (!nameContent) {
      throw new Error('No response from OpenAI for fish name');
    }

    const cleanedNameResponse = cleanJsonResponse(nameContent);
    const nameData = JSON.parse(cleanedNameResponse);
    const fishName = nameData.fishName;

    if (!fishName) {
      throw new Error('No fish name found in AI response');
    }

    console.log(`Identified fish name: ${fishName}`);

    // Step 2: Check if fish exists (with retry)
    console.log('Step 2: Checking if fish already exists...');
    const checkResponse = await safeFetch(
        `${apiBaseUrl}/fish/name/${encodeURIComponent(fishName)}`,
        { method: "GET", headers: { "Content-Type": "application/json" } },
        'check fish name'
    );

    const checkResult = await checkResponse.json();
    console.log('Fish check result:', checkResult);

    // Save image locally (already optimized)
    const imageUrl = await saveImageLocally(imageBuffer, deviceId);

    if (checkResult.success && checkResult.data?.known) {
      // Existing fish - just add to device (rate limit handled server-side)
      console.log(`Fish "${fishName}" is already known, adding to device`);

      try {
        const addExistingResponse = await safeFetch(
            `${apiBaseUrl}/fish/add-existing/${deviceId}/${encodeURIComponent(fishName)}`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ imageUrl })
            },
            'add existing fish to device'
        );

        const addResult = await addExistingResponse.json().catch(() => ({}));
        const skipped = addResult?.data?.skipped === true;
        if (skipped) {
          console.log('Existing fish sighting skipped to avoid spamming (server-side rate limit).');
        } else {
          console.log('Successfully added existing fish to device');
        }
      } catch (e) {
        console.error('Warning: Add existing fish request failed:', e);
      }
      return;
    }

    // Step 3: New fish - get full details (with retry)
    console.log('Step 3: Fish is not known, proceeding with full enrichment...');
    const enrichmentResponse = await withRetry(
        () =>
            openai.chat.completions.create({
              model: "gpt-4o",
              messages: [
                { role: "system", content: imageEnrichementSystemPrompt },
                {
                  role: "user",
                  content: [
                    { type: "text", text: "Please analyze this fish image and provide the structured data as requested." },
                    { type: "image_url", image_url: { url: imageDataUrl } }
                  ]
                }
              ],
              max_tokens: 4096,
              temperature: 0.3
            }),
        { retries: 2, baseMs: 700, label: 'openai:enrichment' }
    );

    const enrichmentContent = enrichmentResponse.choices[0]?.message?.content;
    if (!enrichmentContent) {
      throw new Error('No response from OpenAI for fish enrichment');
    }

    const cleanedEnrichmentResponse = cleanJsonResponse(enrichmentContent);
    console.log('Cleaned enrichment response:', cleanedEnrichmentResponse);
    const enrichmentData = JSON.parse(cleanedEnrichmentResponse);

    // 12) Normalize/merge structures
    const fishData = normalizeFishPayload(enrichmentData);
    if (!fishData || typeof fishData !== 'object') {
      throw new Error('Normalized fish data is invalid');
    }

    // Step 4: Register fish and add to device
    console.log("Sending new fish data to API for registration");
    const registerResponse = await safeFetch(
        `${apiBaseUrl}/fish/process-fish-registration`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fishData })
        },
        'register fish'
    );

    const fishResponse = await registerResponse.json();

    if (fishResponse.success && fishResponse.data) {
      // Step 5: Add to device
      const currentTime = new Date().toISOString();
      const devicePayload = {
        fishName: fishResponse.data.name,
        fish: fishResponse.data,
        imageUrl: imageUrl,
        timestamp: currentTime,
        fishId: fishResponse.data._id
      };

      console.log("Sending new fish data to device endpoint");
      try {
        await safeFetch(
            `${apiBaseUrl}/device/${deviceId}/add`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(devicePayload)
            },
            'add new fish to device'
        );
        console.log('Successfully added new fish to device');
      } catch (e) {
        console.error('Warning: Device endpoint request failed:', e);
      }
    } else {
      throw new Error('Registration API did not return a fish record');
    }
  } catch (error: any) {
    // 13) Centralized error handling with context
    const msg = error?.message || String(error);
    console.error('[fish-image-pipeline] Failed:', msg, { stack: error?.stack });
    // Re-throw to surface to caller (e.g., HTTP layer) with a clean message
    throw new Error(`Image processing failed: ${msg}`);
  }
}
