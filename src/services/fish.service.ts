import { Fish, FishColor, FishImage, Predator, FunFact, Device } from "../db/models";
import { ApiResponse, createSuccessResponse, createErrorResponse } from "../lib/mongooseResponseFormatter";
import mongoose from "mongoose";

// Small helpers
const isString = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isString);
const isObjArray = (v: unknown): v is Record<string, any>[] => Array.isArray(v) && v.every((x) => x && typeof x === "object");

function getImagesBase(): string {
  const explicit = process.env.IMAGE_BASE_URL; // e.g. https://api.example.com/images
  const api = process.env.API_BASE_URL ? `${process.env.API_BASE_URL.replace(/\/+$/, "")}/api/images` : undefined;
  const base = (explicit || api || "/api/images").replace(/\/+$/, "");
  return base;
}

function joinUrl(base: string, path: string) {
  const clean = path.replace(/^\/+/, ""); // strip leading slash from stored paths
  return `${base}/${encodeURIComponent(clean)}`.replace(/([^:]\/)\/+/g, "$1");
}

// Create a new fish with all related data (no Effect)
async function createFishWithData(fishData: any): Promise<ApiResponse<any>> {
  try {
    if (!fishData || typeof fishData !== "object") {
      return createErrorResponse({ message: "Invalid fish payload" }, "Failed to create fish and related data");
    }

    // Split core fields vs related arrays so we don't stuff arrays into the Fish schema
    const {
      colors = [],
      predators = [],
      funFacts = [],
      images = [],
      ...fishCore
    } = fishData;

    // 1) Create the base Fish document
    const fish = new Fish(fishCore);
    const savedFish = await fish.save();

    // 2) Prepare related docs (skip empties)
    const fishId = savedFish._id;
    const ops: Promise<any>[] = [];

    if (Array.isArray(colors) && colors.length) {
      const docs = colors
          .filter((c: any) => c && c.colorName)
          .map((c: any) => ({ fish: fishId, colorName: c.colorName }));
      if (docs.length) ops.push(FishColor.insertMany(docs));
    }

    if (Array.isArray(predators) && predators.length) {
      const docs = predators
          .filter((p: any) => p && p.predatorName)
          .map((p: any) => ({ fish: fishId, predatorName: p.predatorName }));
      if (docs.length) ops.push(Predator.insertMany(docs));
    }

    if (Array.isArray(funFacts) && funFacts.length) {
      const docs = funFacts
          .filter((f: any) => f && f.funFactDescription)
          .map((f: any) => ({ fish: fishId, funFactDescription: f.funFactDescription }));
      if (docs.length) ops.push(FunFact.insertMany(docs));
    }

    if (Array.isArray(images) && images.length) {
      const docs = images
          .filter((i: any) => i && (i.path || i.imageUrl))
          .map((i: any) => ({ fish: fishId, path: i.path || i.imageUrl }));
      if (docs.length) ops.push(FishImage.insertMany(docs));
    }

    // 3) Run inserts in parallel (no session/txn)
    if (ops.length) await Promise.all(ops);

    return createSuccessResponse(savedFish, "Fish and related data created successfully (no transaction)");
  } catch (error) {
    return createErrorResponse(error, "Failed to create fish and related data");
  }
}


// Check if fish exists by name and create if it doesn't exist
async function checkAndCreateFish(fishData: any): Promise<ApiResponse<any>> {
  try {
    // Check if fish already exists by name
    const existingFish = await Fish.findOne({ name: fishData.name });

    if (existingFish) {
      return createSuccessResponse(existingFish, "Fish already exists with this name");
    }

    // If fish doesn't exist, create it with all related data
    return await createFishWithData(fishData);
  } catch (error) {
    return createErrorResponse(error, "Failed to check and create fish");
  }
}

// Process fish registration - main function for the API endpoint
async function processFishRegistration(fishData: any): Promise<ApiResponse<any>> {
  try {
    // --- Validation ---
    // Required
    if (!fishData || !isString(fishData.name)) {
      return createErrorResponse(
          { message: "Fish name is required and must be a non-empty string" },
          "Fish name is required"
      );
    }

    // Optional known fields: adjust as your schema needs
    if (fishData.colors && !(isStringArray(fishData.colors) || isObjArray(fishData.colors))) {
      return createErrorResponse({ message: "colors must be an array of strings or objects" }, "Validation error");
    }
    if (fishData.predators && !(isStringArray(fishData.predators) || isObjArray(fishData.predators))) {
      return createErrorResponse({ message: "predators must be an array of strings or objects" }, "Validation error");
    }
    if (fishData.funFacts && !(isStringArray(fishData.funFacts) || isObjArray(fishData.funFacts))) {
      return createErrorResponse({ message: "funFacts must be an array of strings or objects" }, "Validation error");
    }
    if (fishData.images && !(isStringArray(fishData.images) || isObjArray(fishData.images))) {
      return createErrorResponse({ message: "images must be an array of strings or objects" }, "Validation error");
    }

    // Optional numeric sanity checks (only if provided)
    if (fishData.averageLengthCm != null && (typeof fishData.averageLengthCm !== "number" || fishData.averageLengthCm < 0)) {
      return createErrorResponse({ message: "averageLengthCm must be a positive number" }, "Validation error");
    }
    if (fishData.averageWeightG != null && (typeof fishData.averageWeightG !== "number" || fishData.averageWeightG < 0)) {
      return createErrorResponse({ message: "averageWeightG must be a positive number" }, "Validation error");
    }

    // Check if fish exists and create if it doesn't
    const result = await checkAndCreateFish(fishData);

    if (result.success) {
      return createSuccessResponse(result.data, "Fish processed successfully");
    } else {
      return result; // Return the error response
    }
  } catch (error) {
    return createErrorResponse(error, "Failed to process fish registration");
  }
}

// Get all fish for a specific device (updated for new structure)
async function getFishByDevice(deviceId: string): Promise<ApiResponse<any>> {
  try {
    // Find the device and populate the fish array with full fish details
    const device = await Device.findOne({ deviceIdentifier: deviceId }).populate({
      path: 'fish.fish',
      model: 'Fish'
    });

    if (!device) {
      return createErrorResponse({ message: 'Device not found' }, 'Device not found');
    }

    if (!device.fish || device.fish.length === 0) {
      return createErrorResponse({ message: 'No fish found for this device' }, 'No fish found for this device');
    }

    const base = getImagesBase();

    // Construct proper image URLs
    const fishWithImages = device.fish.map((fishEntry: any) => {
      // some ORMs return Mongoose Docs; convert safely
      const entry = typeof fishEntry.toObject === "function" ? fishEntry.toObject() : fishEntry;
      const file = entry.imageUrl || entry.fileName || entry.image?.fileName || ""; // be flexible
      const fullUrl = file ? joinUrl(base, file) : null;

      return {
        ...entry,
        imageUrl: fullUrl
      };
    });

    return createSuccessResponse(fishWithImages, 'Fish found for device');
  } catch (error) {
    return createErrorResponse(error, 'Something went wrong during the fetching of the fish related to the device: ' + deviceId);
  }
}

// Check if fish exists by name
async function checkFishByName(fishName: string): Promise<ApiResponse<any>> {
  try {
    // Check if fish already exists by name
    const existingFish = await Fish.findOne({ name: fishName });

    if (existingFish) {
      return createSuccessResponse({
        ...existingFish.toObject(),
        known: true
      }, "Fish found with this name");
    }

    // If fish doesn't exist, return with known: false
    return createSuccessResponse({
      name: fishName,
      known: false
    }, "Fish not found with this name");
  } catch (error) {
    return createErrorResponse(error, "Failed to check fish by name");
  }
}

// Add existing fish to device
async function addExistingFishToDevice(deviceId: string, fishName: string, imageUrl: string): Promise<ApiResponse<any>> {
  try {
    // Check if device exists
    const device = await Device.findOne({ deviceIdentifier: deviceId });
    if (!device) {
      return createErrorResponse({ message: 'Device not found' }, 'Device not found');
    }

    // Check if fish exists by name
    const fish = await Fish.findOne({ name: fishName });
    if (!fish) {
      return createErrorResponse({ message: 'Fish not found with this name' }, 'Fish not found');
    }

    // --- Rate limiting to prevent rapid duplicate adds ---
    const windowMs = Number(process.env.DEVICE_FISH_ADD_WINDOW_MS || 5 * 60 * 1000); // default 5min
    const now = new Date();

    // device.fish contains entries with { fish: ObjectId, imageUrl, timestamp, fishId? }
    const recent = (device.fish || []).find((entry: any) => {
      const fishId = (entry.fishId ?? entry.fish);
      const same = fishId && fishId.toString() === fish._id.toString();
      const ts = entry.timestamp ? new Date(entry.timestamp).getTime() : 0;
      return same && now.getTime() - ts < windowMs;
    });

    if (recent) {
      return createSuccessResponse({
        deviceId: device.deviceIdentifier,
        fishId: fish._id,
        fishName: fish.name,
        imageUrl,
        timestamp: new Date(recent.timestamp),
        skipped: true,
        reason: `Rate-limited: same fish added within last ${Math.round(windowMs / 1000)}s`
      }, 'Skipped adding fish due to rate limit');
    }

    // Add fish to device
    device.fish.push({
      fish: fish._id,
      imageUrl: imageUrl,
      timestamp: now,
      fishId: fish._id
    });

    await device.save();

    return createSuccessResponse({
      deviceId: device.deviceIdentifier,
      fishId: fish._id,
      fishName: fish.name,
      imageUrl: imageUrl,
      timestamp: now,
      skipped: false
    }, 'Fish successfully added to device');
  } catch (error) {
    return createErrorResponse(error, 'Failed to add fish to device');
  }
}

export {
  createFishWithData,
  getFishByDevice,
  processFishRegistration,
  checkFishByName,
  addExistingFishToDevice
}
