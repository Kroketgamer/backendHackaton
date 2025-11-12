import { createErrorResponse, createSuccessResponse } from "./mongooseResponseFormatter";
import OpenAI from 'openai';
import { processFishImageSimple } from "./simpleImageProcessor";
import sharp from "sharp";

function cleanJsonFence(s: string): string {
    if (!s) return s;
    let t = s.trim();
    if (t.startsWith('```')) {
        t = t.replace(/^```(?:json|JSON)?\s*/i, '').replace(/\s*```$/i, '').trim();
    }
    const fenced = t.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (fenced?.[1]) t = fenced[1].trim();
    t = t.replace(/^`+|`+$/g, '').trim();
    const first = t.indexOf('{'); const last = t.lastIndexOf('}');
    if (first !== -1 && last !== -1 && last > first) t = t.slice(first, last + 1).trim();
    return t;
}

async function toBase64Jpeg(buf: ArrayBuffer) {
    const maxW = Number(Bun.env.DETECT_IMG_MAX_W || 1024);
    const maxH = Number(Bun.env.DETECT_IMG_MAX_H || 1024);
    const quality = Number(Bun.env.DETECT_IMG_QUALITY || 80);
    const optimized = await sharp(Buffer.from(buf))
        .rotate()
        .resize({ width: maxW, height: maxH, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality, mozjpeg: true })
        .toBuffer();
    return `data:image/jpeg;base64,${optimized.toString('base64')}`;
}

async function callOpenAiVision(openai: OpenAI, imageDataUrl: string, model = "gpt-4o") {
    return openai.chat.completions.create({
        model,
        messages: [
            {
                role: "system",
                content:
                    'You are a fish detection expert. Analyze the image and determine if there are any fish present. ' +
                    'Return a JSON response with: {"hasFish": true/false, "confidence": 0.0-1.0, "description": "brief description"}'
            },
            {
                role: "user",
                content: [
                    { type: "text", text: "Does this image contain any fish? Analyze the image and respond with JSON." },
                    { type: "image_url", image_url: { url: imageDataUrl } }
                ]
            }
        ],
        max_tokens: 200
    });
}

export const handleFishDetection = async (image: ArrayBuffer, deviceId: string) => {
    const apiKey = Bun.env.OPENAI_API_KEY;
    if (!apiKey) {
        return createErrorResponse({ message: "OPENAI_API_KEY not configured" }, "OpenAI Vision API error");
    }

    // ⬅️ Read sync/async mode from env
    const processSync = String(Bun.env.FISH_PROCESSING_SYNC || '').toLowerCase() === 'true';

    const openai = new OpenAI({ apiKey });

    try {
        // Pre-resize + convert to base64 jpeg
        const imageDataUrl = await toBase64Jpeg(image);

        // Try 4o, fallback to 4o-mini on common model/access errors
        let response;
        try {
            response = await callOpenAiVision(openai, imageDataUrl, "gpt-4o");
        } catch (e: any) {
            const msg = (e?.message || "").toLowerCase();
            if (/model|not found|access|permission|rate|quota|unsupported/.test(msg)) {
                response = await callOpenAiVision(openai, imageDataUrl, "gpt-4o-mini");
            } else {
                throw e;
            }
        }

        const content = response.choices?.[0]?.message?.content;
        if (!content) {
            return createErrorResponse({ message: "Empty response from OpenAI Vision" }, "OpenAI Vision API error");
        }

        let detectionResult: { hasFish?: boolean; confidence?: number; description?: string };
        try {
            const cleaned = cleanJsonFence(content);
            detectionResult = JSON.parse(cleaned);
        } catch {
            detectionResult = { hasFish: true, confidence: 0.7, description: "Fallback parse: likely fish" };
        }

        const threshold =
            Number.isFinite(Number(Bun.env.FISH_DETECTION_CONFIDENCE_MIN))
                ? Math.max(0, Math.min(1, Number(Bun.env.FISH_DETECTION_CONFIDENCE_MIN)))
                : 0.65;

        const hasFish = Boolean(detectionResult.hasFish);
        const confidence = Number(detectionResult.confidence ?? 0);

        if (!hasFish || !(confidence >= threshold)) {
            return createSuccessResponse(
                {
                    fishDetected: false,
                    data: [{
                        confidence: Number.isFinite(confidence) ? confidence : 0,
                        description: hasFish
                            ? `Detection below threshold (${confidence.toFixed(2)} < ${threshold.toFixed(2)})`
                            : "No fish detected in the image"
                    }]
                },
                hasFish ? `Detection below threshold (${threshold})` : "Successfully processed image but no fish detected"
            );
        }

        // ⬅️ Sync vs Async execution of the full enrichment + DB write
        if (processSync) {
            console.log('[fishDetection] Sync mode: starting enrichment');
            await processFishImageSimple(image, deviceId);
            console.log('[fishDetection] Sync mode: enrichment complete');

            return createSuccessResponse({
                fishDetected: true,
                data: [{
                    confidence,
                    description: detectionResult.description || "Fish detected in image"
                }],
                processing: "synchronous"
            }, "Fish detected and processed synchronously.");
        } else {
            console.log('[fishDetection] Async mode: starting enrichment');
            processFishImageSimple(image, deviceId)
                .then(() => console.log('[fishDetection] Async mode: enrichment complete'))
                .catch(err => console.error('[fishDetection] Async mode: enrichment failed', err));

            return createSuccessResponse({
                fishDetected: true,
                data: [{
                    confidence,
                    description: detectionResult.description || "Fish detected in image"
                }],
                processing: "asynchronous"
            }, "Fish detected! Processing image in background...");
        }
    } catch (error: any) {
        const detail = (Bun.env.NODE_ENV === 'production') ? undefined : (error?.message || error);
        console.error('[vision] detection failed:', error);
        return createErrorResponse(
            { message: "OpenAI Vision call failed", detail },
            "OpenAI Vision API error"
        );
    }
};
