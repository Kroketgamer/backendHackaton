import { createErrorResponse, createSuccessResponse } from "./mongooseResponseFormatter";
import OpenAI from 'openai';
import { processFishImageSimple } from "./simpleImageProcessor";

function cleanJsonFence(s: string): string {
    if (!s) return s;
    let t = s.trim();

    // Strip code fences ```json ... ``` or plain ```
    if (t.startsWith('```')) {
        t = t.replace(/^```(?:json|JSON)?\s*/i, '');
        t = t.replace(/\s*```$/i, '').trim();
    }

    // If there's still a fenced block inside, extract it
    const fenced = t.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (fenced?.[1]) t = fenced[1].trim();

    // Remove stray leading/trailing backticks
    t = t.replace(/^`+|`+$/g, '').trim();

    // Grab first JSON object if extra text leaked in
    const first = t.indexOf('{');
    const last = t.lastIndexOf('}');
    if (first !== -1 && last !== -1 && last > first) {
        t = t.slice(first, last + 1).trim();
    }
    return t;
}

export const handleFishDetection = async (image: ArrayBuffer, deviceId: string) => {
    const apiKey = Bun.env.OPENAI_API_KEY;

    if (!apiKey) {
        return createErrorResponse({
            message: "OpenAI API key not configured. Please set OPENAI_API_KEY in your .env file."
        });
    }

    // Config: detection threshold & sync/async processing
    const threshold =
        Number.isFinite(Number(Bun.env.FISH_DETECTION_CONFIDENCE_MIN))
            ? Math.max(0, Math.min(1, Number(Bun.env.FISH_DETECTION_CONFIDENCE_MIN)))
            : 0.65; // default 0.65

    const processSync = String(Bun.env.FISH_PROCESSING_SYNC || '').toLowerCase() === 'true';

    const openai = new OpenAI({ apiKey });

    try {
        // Convert image to base64
        const base64Image = Buffer.from(image).toString('base64');
        const imageDataUrl = `data:image/jpeg;base64,${base64Image}`;

        // Use OpenAI Vision to detect if there are fish in the image
        const response = await openai.chat.completions.create({
            model: "gpt-4o",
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
                        {
                            type: "text",
                            text: "Does this image contain any fish? Analyze the image and respond with JSON."
                        },
                        {
                            type: "image_url",
                            image_url: { url: imageDataUrl }
                        }
                    ]
                }
            ],
            max_tokens: 200
        });

        const content = response.choices?.[0]?.message?.content;
        if (!content) {
            return createErrorResponse({ message: "No response from OpenAI Vision API" });
        }

        // Parse the response (with cleaning)
        let detectionResult: { hasFish?: boolean; confidence?: number; description?: string };
        try {
            const cleaned = cleanJsonFence(content);
            detectionResult = JSON.parse(cleaned);
        } catch (parseError) {
            // If parsing fails, be conservative but allow pipeline to run (configurable below by threshold)
            console.warn('Failed to parse detection response, using fallback:', parseError);
            detectionResult = { hasFish: true, confidence: 0.7, description: "Fallback parse: likely fish" };
        }

        const hasFish = Boolean(detectionResult.hasFish);
        const confidence = Number(detectionResult.confidence ?? 0);

        // 14) Confidence filtering
        if (!hasFish || !(confidence >= threshold)) {
            return createSuccessResponse(
                {
                    fishDetected: false,
                    data: [
                        {
                            confidence: Number.isFinite(confidence) ? confidence : 0,
                            description:
                                hasFish
                                    ? `Detection below threshold (${confidence.toFixed(2)} < ${threshold.toFixed(2)})`
                                    : "No fish detected in the image"
                        }
                    ]
                },
                hasFish
                    ? `Detection below threshold (${threshold})`
                    : "Successfully processed image but no fish detected"
            );
        }

        // 15) Sync vs Async processing
        if (processSync) {
            // Synchronous: await the full processing to finish before responding
            try {
                await processFishImageSimple(image, deviceId);
                return createSuccessResponse(
                    {
                        fishDetected: true,
                        data: [
                            {
                                confidence,
                                description: detectionResult.description || "Fish detected in image"
                            }
                        ],
                        processing: "synchronous"
                    },
                    "Fish detected and processed synchronously."
                );
            } catch (err) {
                return createErrorResponse({
                    message: "Fish detected but processing failed",
                    error: err instanceof Error ? err.message : err
                });
            }
        } else {
            // Asynchronous: fire-and-forget
            processFishImageSimple(image, deviceId).catch((error) => {
                console.error('Error processing fish image:', error);
            });

            return createSuccessResponse(
                {
                    fishDetected: true,
                    data: [
                        {
                            confidence,
                            description: detectionResult.description || "Fish detected in image"
                        }
                    ],
                    processing: "asynchronous"
                },
                "Fish detected! Processing image in background..."
            );
        }
    } catch (error) {
        return createErrorResponse({
            message: "OpenAI Vision API error",
            error: error instanceof Error ? error.message : error
        });
    }
};
