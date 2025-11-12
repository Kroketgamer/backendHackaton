import { Device } from "../db/models";
import { ApiResponse, createErrorResponse, createSuccessResponse } from "../lib/mongooseResponseFormatter";
import OpenAI from 'openai';

export async function getFishDataAndChat(deviceIdentifier: string, userMessage: string): Promise<ApiResponse<any>> {
  try {
    function validateUserMessage(message: string): { isValid: boolean; error?: string } {
      const MAX_MESSAGE_LENGTH = 500;

      if (!message || message.trim().length === 0) {
        return { isValid: false, error: "Message cannot be empty." };
      }

      if (message.length > MAX_MESSAGE_LENGTH) {
        return { isValid: false, error: `Message cannot exceed ${MAX_MESSAGE_LENGTH} characters.` };
      }

      const invalidContentRegex = /[<>]/;
      if (invalidContentRegex.test(message)) {
        return { isValid: false, error: "Message contains invalid characters." };
      }

      return { isValid: true };
    }

    const validation = validateUserMessage(userMessage);
    if (!validation.isValid) {
      return createErrorResponse({ message: validation.error }, "Invalid user message");
    }

    const device = await Device.findOne({ deviceIdentifier }).populate('fish.fish');
    if (!device) {
      return createErrorResponse({ message: 'Device not found' }, 'Device has not been registered yet');
    }

    if (!device.fish || device.fish.length === 0) {
      return createErrorResponse({ message: 'No fish data found for this device' }, 'No fish data available');
    }

    const fishData = device.fish.map(fishEntry => {
      const fish = fishEntry.fish as any;
      return {
        name: fish.name || "Unknown",
        family: fish.family || "Unknown",
        size: fish.size || "Unknown",
        waterType: fish.waterType || "Unknown",
        description: fish.description || "No description available",
        habitat: fish.habitat || "Unknown",
        conservationStatus: fish.conservationStatus || "Unknown"
      };
    });

    const apiKey = Bun.env.OPENAI_API_KEY;
    if (!apiKey) {
      return createErrorResponse({ message: 'OpenAI API key not configured' }, 'No OpenAI API key found. Please set OPENAI_API_KEY in your .env file');
    }

    const client = new OpenAI({ apiKey });
    const modelName = "gpt-4o";

    const systemMessage = `You are a helpful assistant. Here is the fish data for the device:
    ${fishData.map(fish => `
    - Name: ${fish.name}
    - Family: ${fish.family}
    - Size: ${fish.size}
    - Water Type: ${fish.waterType}
    - Description: ${fish.description}
    - Habitat: ${fish.habitat}
    - Conservation Status: ${fish.conservationStatus}`).join("\n")}
    Use this information to answer the user's questions about the fish.`;

    const response = await client.chat.completions.create({
      model: modelName,
      messages: [
        { role: "system", content: systemMessage },
        { role: "user", content: userMessage }
      ],
      max_tokens: 1000,
      temperature: 0.7
    });

    const aiResponse = response.choices[0]?.message?.content;
    if (!aiResponse || aiResponse.trim().length === 0) {
      return createErrorResponse({ message: 'AI response is empty or invalid' }, 'No valid response received from AI');
    }

    return createSuccessResponse({ response: aiResponse }, 'Successfully processed chat request');
  } catch (error) {
    console.error('Chat service error:', error);
    return createErrorResponse(
        { message: `Chat processing failed: ${error instanceof Error ? error.message : 'Unknown error'}` },
        'Failed to process chat request'
    );
  }
}