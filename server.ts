import express from "express";
import path from "path";
import dotenv from "dotenv";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI, Type } from "@google/genai";
import { 
  SensorReading, 
  Farm, 
  Alert, 
  DiseaseReport, 
  MandiPrice, 
  GovernmentScheme,
  CropRecommendationResult
} from "./src/types";

dotenv.config();

const app = express();
const PORT = 3000;

app.use(express.json({ limit: "20mb" }));

// Lazy initialize Gemini API Client to prevent crash if key is missing
let aiClient: GoogleGenAI | null = null;
const isGeminiEnabled = !!process.env.GEMINI_API_KEY;

function getGeminiClient(): GoogleGenAI | null {
  if (!process.env.GEMINI_API_KEY) {
    return null;
  }
  if (!aiClient) {
    aiClient = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        }
      }
    });
  }
  return aiClient;
}

// ==========================================
// MOCK DATABASE & SEED DATA (Indian Context)
// ==========================================

const INITIAL_FARMS: Farm[] = [
  {
    id: "farm-1",
    name: "Sri Rama Agri Fields",
    location: "Anantapur, Andhra Pradesh",
    state: "Andhra Pradesh",
    district: "Anantapur",
    latitude: 14.6819,
    longitude: 77.6006,
    currentCrop: "Groundnut",
    soilMoistureThreshold: 30, // Turn on pump below 30% moisture
    pumpStatus: "OFF",
    autoIrrigationEnabled: true,
    npk: { n: 42, p: 25, k: 30 }
  },
  {
    id: "farm-2",
    name: "Golden Punjab Fields",
    location: "Bathinda, Punjab",
    state: "Punjab",
    district: "Bathinda",
    latitude: 30.2110,
    longitude: 74.9455,
    currentCrop: "Wheat",
    soilMoistureThreshold: 35,
    pumpStatus: "OFF",
    autoIrrigationEnabled: false,
    npk: { n: 80, p: 40, k: 50 }
  },
  {
    id: "farm-3",
    name: "Vidarbha Cotton Hub",
    location: "Wardha, Maharashtra",
    state: "Maharashtra",
    district: "Wardha",
    latitude: 20.7453,
    longitude: 78.6022,
    currentCrop: "Cotton",
    soilMoistureThreshold: 28,
    pumpStatus: "OFF",
    autoIrrigationEnabled: true,
    npk: { n: 50, p: 30, k: 45 }
  }
];

// Helper to generate historical sensor readings
function generateHistory(farmId: string, hours: number = 24): SensorReading[] {
  const readings: SensorReading[] = [];
  const now = new Date();
  
  // Base parameters depending on the farm
  let baseMoisture = 35;
  let baseTemp = 32;
  let basePH = 6.8;
  let baseEC = 1.2;
  
  if (farmId === "farm-1") { // Anantapur (dry, sandy, slightly alkaline)
    baseMoisture = 28;
    baseTemp = 35;
    basePH = 7.4;
    baseEC = 0.9;
  } else if (farmId === "farm-2") { // Punjab (fertile, cooler, optimal pH)
    baseMoisture = 42;
    baseTemp = 24;
    basePH = 6.5;
    baseEC = 1.6;
  } else if (farmId === "farm-3") { // Vidarbha (clayey black soil, hot)
    baseMoisture = 31;
    baseTemp = 36;
    basePH = 7.0;
    baseEC = 1.1;
  }

  for (let i = hours; i >= 0; i--) {
    const time = new Date(now.getTime() - i * 60 * 60 * 1000);
    // Add sinusoidal variations for day/night temperature & humidity
    const hour = time.getHours();
    const tempVar = Math.sin((hour - 6) * Math.PI / 12) * 5; // hottest at 2pm, coolest at 2am
    const humidityVar = -Math.sin((hour - 6) * Math.PI / 12) * 15;
    
    // Gradual soil moisture decrease unless pump turned on
    const moistureDecrease = (hours - i) * 0.15;
    let currentMoisture = Math.max(10, baseMoisture - moistureDecrease + Math.sin(i * 0.5) * 2);

    readings.push({
      timestamp: time.toISOString(),
      soilMoisture: Math.round(currentMoisture * 10) / 10,
      airTemp: Math.round((baseTemp + tempVar) * 10) / 10,
      airHumidity: Math.round((60 + humidityVar) * 10) / 10,
      soilTemp: Math.round((baseTemp - 2 + tempVar * 0.3) * 10) / 10,
      ph: Math.round((basePH + Math.sin(i * 0.1) * 0.05) * 100) / 100,
      ec: Math.round((baseEC + Math.cos(i * 0.1) * 0.04) * 100) / 100,
      waterLevel: Math.round((85 - (hours - i) * 0.5 + Math.sin(i * 0.2) * 1) * 10) / 10,
      waterFlow: 0 // flow is 0 unless pump is active
    });
  }
  return readings;
}

// In-memory active stores
const farms: Farm[] = [...INITIAL_FARMS];
const sensorHistories: Record<string, SensorReading[]> = {
  "farm-1": generateHistory("farm-1", 24),
  "farm-2": generateHistory("farm-2", 24),
  "farm-3": generateHistory("farm-3", 24),
};

// Queue to simulate offline ESP32 buffered data
const offlineBuffers: Record<string, SensorReading[]> = {
  "farm-1": [],
  "farm-2": [],
  "farm-3": [],
};

const INITIAL_ALERTS: Alert[] = [
  {
    id: "alert-1",
    type: "warning",
    category: "Weather",
    message: "Anantapur: Dry spell predicted from July 10 to July 16. Increase soil moisture reservoir monitoring by 15%.",
    timestamp: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    smsSent: true,
    voiceAlertAvailable: true,
  },
  {
    id: "alert-2",
    type: "danger",
    category: "Irrigation",
    message: "Vidarbha Farm: Critical soil moisture level detected (26.5%). Automated pump triggered successfully.",
    timestamp: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
    smsSent: true,
    voiceAlertAvailable: true,
  },
  {
    id: "alert-3",
    type: "info",
    category: "Government",
    message: "New Subsidy: PM-KUSUM Scheme offers 60% subsidy for installing solar-powered water pumps in Andhra Pradesh.",
    timestamp: new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString(),
    smsSent: false,
    voiceAlertAvailable: false,
  }
];
const alerts: Alert[] = [...INITIAL_ALERTS];

const MANDI_PRICES: MandiPrice[] = [
  { id: "m-1", crop: "Groundnut", market: "Anantapur Mandi", price: 6800, prevPrice: 6650, trend: "up", state: "Andhra Pradesh" },
  { id: "m-2", crop: "Wheat", market: "Bathinda Mandi", price: 2350, prevPrice: 2350, trend: "stable", state: "Punjab" },
  { id: "m-3", crop: "Cotton (Kapas)", market: "Wardha Mandi", price: 7100, prevPrice: 7250, trend: "down", state: "Maharashtra" },
  { id: "m-4", crop: "Paddy (Basmati)", market: "Amritsar Mandi", price: 4100, prevPrice: 3950, trend: "up", state: "Punjab" },
  { id: "m-5", crop: "Maize", market: "Davangere Mandi", price: 2150, prevPrice: 2100, trend: "up", state: "Karnataka" },
];

const GOVERNMENT_SCHEMES: GovernmentScheme[] = [
  {
    id: "s-1",
    title: "PM-KISAN Samman Nidhi",
    description: "Income support of ₹6,000 per year in three equal installments to all landholding farmer families.",
    benefit: "Direct Benefit Transfer (DBT) of ₹2,000 every 4 months.",
    eligibility: "All small and marginal landholder farmer families having cultivable landholding."
  },
  {
    id: "s-2",
    title: "Pradhan Mantri Fasal Bima Yojana (PMFBY)",
    description: "Crop insurance scheme offering financial support to farmers experiencing crop loss due to natural calamities, pests or diseases.",
    benefit: "Low premium rates (1.5% - 2% for foodcrops, 5% for commercial crops). Full insurance payout against verified damage.",
    eligibility: "All farmers growing notified crops in notified areas during crop seasons."
  },
  {
    id: "s-3",
    title: "PM-KUSUM Scheme",
    description: "Provides solar water pumps and grid-connected solar power plants to farmers, reducing reliance on diesel generator pumps.",
    benefit: "60% subsidy on solar pump installation. Farmers can sell surplus solar power back to grid at ₹3.50/unit.",
    eligibility: "Individual farmers, groups of water users, FPOs, and cooperative societies."
  },
  {
    id: "s-4",
    title: "Soil Health Card Scheme",
    description: "Government conducts soil testing and issues cards indicating soil nutrients status (NPK, Micro-nutrients, pH, EC) and customized fertilizer dosage advice.",
    benefit: "Helps farmers optimize fertilizer quantity to improve soil fertility and save input cost.",
    eligibility: "All Indian landholding farmers. Testing conducted every 2 years."
  }
];

const DISEASE_REPORTS: DiseaseReport[] = [
  {
    id: "report-1",
    farmId: "farm-1",
    crop: "Tomato",
    imageUrl: "https://images.unsplash.com/photo-1592417817098-8f3d6eb19675?w=500&auto=format&fit=crop&q=60",
    status: "expert_reviewed",
    diagnosis: "Early Blight (Alternaria solani)",
    confidence: 94,
    treatment: "Spray Mancozeb (0.2%) or Copper Oxychloride (0.3%) at 10-15 days intervals. Prune lower diseased leaves to stop soil splash.",
    expertOfficer: {
      name: "Dr. Ramesh Babu",
      center: "Rythu Seva Kendra, Anantapur",
      phone: "+91 94405 12345",
      status: "Resolved",
      comment: "Confirmed as Early Blight. Mancozeb spray is appropriate. Advised farmer to avoid overhead watering."
    },
    timestamp: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString()
  }
];

// ==========================================
// API ENDPOINTS
// ==========================================

// 1. Get Farms
app.get("/api/farms", (req, res) => {
  res.json(farms);
});

// Create/Register Farm
app.post("/api/farms", (req, res) => {
  const { name, location, state, district, latitude, longitude, currentCrop, soilMoistureThreshold } = req.body;
  if (!name || !location) {
    return res.status(400).json({ error: "Name and Location are required." });
  }

  const newFarm: Farm = {
    id: `farm-${Date.now()}`,
    name,
    location,
    state: state || "Unknown",
    district: district || "Unknown",
    latitude: Number(latitude) || 20.0,
    longitude: Number(longitude) || 78.0,
    currentCrop: currentCrop || "Fallow",
    soilMoistureThreshold: Number(soilMoistureThreshold) || 30,
    pumpStatus: "OFF",
    autoIrrigationEnabled: true,
    npk: { n: Math.floor(Math.random() * 50) + 30, p: Math.floor(Math.random() * 30) + 15, k: Math.floor(Math.random() * 40) + 20 }
  };

  farms.push(newFarm);
  sensorHistories[newFarm.id] = generateHistory(newFarm.id, 24);
  offlineBuffers[newFarm.id] = [];

  res.status(201).json(newFarm);
});

// 2. Get Sensor History for a Farm
app.get("/api/farms/:id/sensors", (req, res) => {
  const history = sensorHistories[req.params.id] || [];
  const buffer = offlineBuffers[req.params.id] || [];
  res.json({ history, offlineBuffer: buffer });
});

// 3. Simulated ESP32 Sensor Push / Edge Decision Engine
app.post("/api/farms/:id/sensors/push", (req, res) => {
  const farmId = req.params.id;
  const farm = farms.find(f => f.id === farmId);
  if (!farm) {
    return res.status(404).json({ error: "Farm not found" });
  }

  const { isOffline, reading } = req.body;
  const sensorReading: SensorReading = {
    timestamp: reading?.timestamp || new Date().toISOString(),
    soilMoisture: Number(reading?.soilMoisture) ?? 32,
    airTemp: Number(reading?.airTemp) ?? 31,
    airHumidity: Number(reading?.airHumidity) ?? 65,
    soilTemp: Number(reading?.soilTemp) ?? 29,
    ph: Number(reading?.ph) ?? 6.8,
    ec: Number(reading?.ec) ?? 1.2,
    waterLevel: Number(reading?.waterLevel) ?? 80,
    waterFlow: farm.pumpStatus === "ON" ? 15.5 : 0
  };

  // EDGE IRRIGATION DECISION TREE SIMULATOR
  let localDecisionTriggered = false;
  if (farm.autoIrrigationEnabled) {
    // If moisture is below threshold, turn pump ON
    if (sensorReading.soilMoisture < farm.soilMoistureThreshold && farm.pumpStatus === "OFF") {
      farm.pumpStatus = "ON";
      sensorReading.waterFlow = 15.5; // active irrigation flow
      localDecisionTriggered = true;
      
      const newAlert: Alert = {
        id: `alert-${Date.now()}`,
        type: "danger",
        category: "Irrigation",
        message: `Edge Node Trigger (${farm.name}): Moisture fell to ${sensorReading.soilMoisture}%. Automatically switched pump ON.`,
        timestamp: new Date().toISOString(),
        smsSent: true,
        voiceAlertAvailable: true
      };
      alerts.unshift(newAlert);
    }
    // If moisture rises above threshold + 8%, turn pump OFF
    else if (sensorReading.soilMoisture >= (farm.soilMoistureThreshold + 8) && farm.pumpStatus === "ON") {
      farm.pumpStatus = "OFF";
      sensorReading.waterFlow = 0;
      localDecisionTriggered = true;

      const newAlert: Alert = {
        id: `alert-${Date.now()}`,
        type: "success",
        category: "Irrigation",
        message: `Edge Node Trigger (${farm.name}): Adequate moisture reached (${sensorReading.soilMoisture}%). Switched pump OFF automatically.`,
        timestamp: new Date().toISOString(),
        smsSent: true,
        voiceAlertAvailable: true
      };
      alerts.unshift(newAlert);
    }
  }

  if (isOffline) {
    // If ESP32 is acting in 'Offline Mode', push reading to local SPIFFS buffer
    if (!offlineBuffers[farmId]) offlineBuffers[farmId] = [];
    offlineBuffers[farmId].push(sensorReading);
    return res.json({ 
      status: "buffered_locally", 
      message: "Node is offline. Sensor data safely stored in ESP32 SPIFFS memory.",
      edgePumpAction: localDecisionTriggered ? `Pump changed to ${farm.pumpStatus}` : "No pump action"
    });
  } else {
    // Online sync
    if (!sensorHistories[farmId]) sensorHistories[farmId] = [];
    sensorHistories[farmId].push(sensorReading);
    
    // Keep max 100 entries for performance
    if (sensorHistories[farmId].length > 100) {
      sensorHistories[farmId].shift();
    }

    return res.json({ 
      status: "synced_online", 
      pumpStatus: farm.pumpStatus,
      edgePumpAction: localDecisionTriggered ? `Edge logic switched pump ${farm.pumpStatus}` : "No edge pump action triggered"
    });
  }
});

// 4. Force Sync Offline Buffer
app.post("/api/farms/:id/sync", (req, res) => {
  const farmId = req.params.id;
  const buffer = offlineBuffers[farmId] || [];
  if (buffer.length === 0) {
    return res.json({ success: true, message: "No buffered readings to sync." });
  }

  if (!sensorHistories[farmId]) sensorHistories[farmId] = [];
  
  // Add all buffered entries
  sensorHistories[farmId].push(...buffer);
  sensorHistories[farmId].sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
  
  // Clear buffer
  offlineBuffers[farmId] = [];

  // Generate success alert
  const syncAlert: Alert = {
    id: `alert-${Date.now()}`,
    type: "success",
    category: "Irrigation",
    message: `ESP32 connection restored for farm! ${buffer.length} offline-buffered sensor readings automatically synced with the cloud.`,
    timestamp: new Date().toISOString(),
    smsSent: false,
    voiceAlertAvailable: false
  };
  alerts.unshift(syncAlert);

  res.json({ success: true, syncedCount: buffer.length });
});

// 5. Toggle Pump / Edit Pump Thresholds
app.post("/api/farms/:id/irrigation-control", (req, res) => {
  const farm = farms.find(f => f.id === req.params.id);
  if (!farm) {
    return res.status(404).json({ error: "Farm not found" });
  }

  const { pumpStatus, autoIrrigationEnabled, soilMoistureThreshold } = req.body;
  if (pumpStatus !== undefined) farm.pumpStatus = pumpStatus;
  if (autoIrrigationEnabled !== undefined) farm.autoIrrigationEnabled = autoIrrigationEnabled;
  if (soilMoistureThreshold !== undefined) farm.soilMoistureThreshold = Number(soilMoistureThreshold);

  res.json({ success: true, farm });
});

// Update Farm Location / GPS / State / District via Google Maps
app.post("/api/farms/:id/location", (req, res) => {
  const farm = farms.find(f => f.id === req.params.id);
  if (!farm) {
    return res.status(404).json({ error: "Farm not found" });
  }

  const { location, state, district, latitude, longitude } = req.body;
  if (location !== undefined) farm.location = location;
  if (state !== undefined) farm.state = state;
  if (district !== undefined) farm.district = district;
  if (latitude !== undefined) farm.latitude = Number(latitude);
  if (longitude !== undefined) farm.longitude = Number(longitude);

  res.json({ success: true, farm });
});

// 6. Get Alerts
app.get("/api/alerts", (req, res) => {
  res.json(alerts);
});

// Create Manual Alert (Simulator helper)
app.post("/api/alerts", (req, res) => {
  const { category, message, type } = req.body;
  const newAlert: Alert = {
    id: `alert-${Date.now()}`,
    type: type || "info",
    category: category || "Weather",
    message: message || "General Alert",
    timestamp: new Date().toISOString(),
    smsSent: true,
    voiceAlertAvailable: true
  };
  alerts.unshift(newAlert);
  res.json(newAlert);
});

// 7. Mandi Prices
app.get("/api/mandi-prices", (req, res) => {
  res.json(MANDI_PRICES);
});

// 8. Govt Schemes
app.get("/api/government-schemes", (req, res) => {
  res.json(GOVERNMENT_SCHEMES);
});

// ==========================================
// AI ADVANCED MODULES (INTEGRATING GEMINI)
// ==========================================

// 9. AI Smart Crop Recommendation
app.post("/api/crop-recommendation", async (req, res) => {
  const { farmId, npk, ph, ec, state, district } = req.body;
  const client = getGeminiClient();

  if (!client) {
    // Graceful offline mock fallback
    const mockRecommendations: CropRecommendationResult[] = [
      {
        cropName: "Pearl Millet (Bajra)",
        confidence: 94,
        profitEstimate: "₹45,000 - ₹52,000 per acre",
        waterRequirement: "Low",
        riskScore: 15,
        reasoning: `Based on your low soil Nitrogen (${npk?.n || 40} mg/kg) and dry location, Bajra is highly recommended. It grows optimally in alkaline soils (pH ${ph || 7.2}), has exceptional drought tolerance, and demands 65% less water than cash crops like cotton.`
      },
      {
        cropName: "Sorghum (Jowar)",
        confidence: 88,
        profitEstimate: "₹38,000 - ₹44,000 per acre",
        waterRequirement: "Low",
        riskScore: 20,
        reasoning: "Jowar thrives in warm temperatures and holds a robust market price for fodder and grain. Highly compatible with sandy-clay soils and low Nitrogen levels."
      },
      {
        cropName: "Cluster Beans (Guar)",
        confidence: 82,
        profitEstimate: "₹42,000 - ₹50,000 per acre",
        waterRequirement: "Low",
        riskScore: 25,
        reasoning: "A leguminous crop that naturally fixes atmospheric nitrogen, reviving exhausted soil fertility. Demands minimal groundwater and enjoys reliable commercial industrial gum demand."
      }
    ];
    return res.json({ source: "mock", recommendations: mockRecommendations });
  }

  try {
    const prompt = `You are an agronomy AI specializing in Indian farming. Provide 3 smart crop recommendations for a farm with:
Soil Nutrients NPK: N=${npk?.n || 45} mg/kg, P=${npk?.p || 25} mg/kg, K=${npk?.k || 30} mg/kg
Soil pH: ${ph || 7.2}
Electrical Conductivity (EC): ${ec || 1.1} mS/cm
Location: ${district || "Anantapur"}, ${state || "Andhra Pradesh"}

Respond with a strictly formatted JSON array matching this structure:
[{
  "cropName": "Name of crop",
  "confidence": 95,
  "profitEstimate": "₹45,000 - ₹52,000 per acre",
  "waterRequirement": "Low", // Low, Medium, High
  "riskScore": 15, // 0-100
  "reasoning": "agronomic explanation of why this fits pH, NPK, weather and location."
}]`;

    const response = await client.models.generateContent({
      model: "gemini-3.5-flash",
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              cropName: { type: Type.STRING },
              confidence: { type: Type.INTEGER },
              profitEstimate: { type: Type.STRING },
              waterRequirement: { type: Type.STRING },
              riskScore: { type: Type.INTEGER },
              reasoning: { type: Type.STRING }
            },
            required: ["cropName", "confidence", "profitEstimate", "waterRequirement", "riskScore", "reasoning"]
          }
        }
      }
    });

    const result = JSON.parse(response.text || "[]");
    res.json({ source: "gemini", recommendations: result });
  } catch (error: any) {
    console.error("Gemini Crop Recommendation Error:", error);
    res.status(500).json({ error: "Failed to fetch AI crop recommendation. " + error.message });
  }
});

// 10. AI Fertilizer Recommendation
app.post("/api/fertilizer-recommendation", async (req, res) => {
  const { crop, npk, ph, growthStage } = req.body;
  const client = getGeminiClient();

  if (!client) {
    // Graceful fallbacks
    let recommendationText = `For ${crop || "Rice"} at ${growthStage || "Vegetative Stage"} with low soil Nitrogen:\n1. Apply 40kg of Urea per acre after 7 days.\n2. Ensure balanced moisture during fertilizer uptake.\n3. Incorporate organic bio-fertilizers to sustain long-term soil micro-flora.`;
    return res.json({ source: "mock", recommendation: recommendationText });
  }

  try {
    const prompt = `You are a crop soil fertilizer advisor. Recommend specific fertilizers for:
Crop: ${crop || "Rice"}
Growth Stage: ${growthStage || "Vegetative (30 days)"}
Soil Nutrients NPK: N=${npk?.n || 40}, P=${npk?.p || 20}, K=${npk?.k || 30}
Soil pH: ${ph || 6.8}

Provide highly practical, actionable fertilizer recommendations for Indian farming conditions. Give precise weights, timing, and agricultural safety practices (such as splitting doses, soil moisture preparation). Format your response cleanly in Markdown.`;

    const response = await client.models.generateContent({
      model: "gemini-3.5-flash",
      contents: prompt
    });

    res.json({ source: "gemini", recommendation: response.text });
  } catch (error: any) {
    console.error("Gemini Fertilizer Advisor Error:", error);
    res.status(500).json({ error: "Failed to fetch AI Fertilizer Advisory. " + error.message });
  }
});

// 11. AI Crop Disease Diagnosis
app.get("/api/disease-reports", (req, res) => {
  res.json(DISEASE_REPORTS);
});

app.post("/api/disease-detection", async (req, res) => {
  const { farmId, crop, base64Image, description } = req.body;
  const client = getGeminiClient();

  const reportId = `report-${Date.now()}`;
  const defaultOfficer = {
    name: "Dr. Ramesh Babu",
    center: "Rythu Seva Kendra, Anantapur",
    phone: "+91 94405 12345",
    status: "Assigned" as const,
    comment: "Your report has been received and automatically analyzed by Kisan Alert AI. An expert Agronomist is assigned to double-check this case shortly."
  };

  const newReport: DiseaseReport = {
    id: reportId,
    farmId: farmId || "farm-1",
    crop: crop || "Tomato",
    imageUrl: base64Image || "https://images.unsplash.com/photo-1592417817098-8f3d6eb19675?w=500&auto=format&fit=crop&q=60",
    status: "diagnosed",
    timestamp: new Date().toISOString()
  };

  if (!client) {
    // Mock diagnostic based on crop type
    let diagnosis = "Leaf Spot (Cercospora)";
    let confidence = 85;
    let treatment = "Spray Chlorothalonil (0.2%) or Dithane M-45 (0.2%). Maintain proper plant spacing and crop rotation to avoid high humidity build-up.";

    if (crop?.toLowerCase() === "tomato") {
      diagnosis = "Early Blight (Alternaria solani)";
      confidence = 91;
      treatment = "Apply Mancozeb 75% WP @ 2g/litre or Copper Oxychloride 50% WP @ 3g/litre of water. Prune bottom leaves to reduce splash infection.";
    } else if (crop?.toLowerCase() === "wheat") {
      diagnosis = "Yellow Rust (Puccinia striiformis)";
      confidence = 88;
      treatment = "Spray Propiconazole 25 EC (Tilt) @ 1ml/litre of water. Choose rust-resistant seed cultivars like HD-2967 or HD-3086 next season.";
    } else if (crop?.toLowerCase() === "cotton") {
      diagnosis = "Bacterial Leaf Blight (Angular Leaf Spot)";
      confidence = 86;
      treatment = "Spray Copper Oxychloride (0.3%) combined with Streptocycline (100 ppm) at the onset of disease. Avoid water stagnation.";
    }

    newReport.diagnosis = diagnosis;
    newReport.confidence = confidence;
    newReport.treatment = treatment;
    newReport.expertOfficer = defaultOfficer;

    DISEASE_REPORTS.unshift(newReport);
    
    // Auto trigger alert
    alerts.unshift({
      id: `alert-disease-${Date.now()}`,
      type: "warning",
      category: "Disease",
      message: `New disease case detected in ${crop || "crops"}: ${diagnosis} (${confidence}% confidence). Support case forwarded to RSK.`,
      timestamp: new Date().toISOString(),
      smsSent: true,
      voiceAlertAvailable: true
    });

    return res.json({ source: "mock", report: newReport });
  }

  try {
    // Remove data:image/...;base64, prefix if present
    const base64DataOnly = base64Image.replace(/^data:image\/\w+;base64,/, "");
    
    const imagePart = {
      inlineData: {
        mimeType: "image/jpeg",
        data: base64DataOnly
      }
    };

    const textPart = {
      text: `Analyze this agricultural leaf image. The crop is: ${crop}.
Additional symptoms description: ${description || "None provided"}.
Diagnose the crop disease, provide a confidence percentage (0-100), and suggest specific, practical treatments (fungicides, organic methods, cultural practices) suited for Indian farmers.

Respond with a strictly formatted JSON object matching this structure:
{
  "diagnosis": "Name of the crop disease (and scientific name)",
  "confidence": 92,
  "treatment": "Detailed step-by-step treatment guidelines"
}`
    };

    const response = await client.models.generateContent({
      model: "gemini-3.5-flash",
      contents: { parts: [imagePart, textPart] },
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            diagnosis: { type: Type.STRING },
            confidence: { type: Type.INTEGER },
            treatment: { type: Type.STRING }
          },
          required: ["diagnosis", "confidence", "treatment"]
        }
      }
    });

    const parsed = JSON.parse(response.text || "{}");
    
    newReport.diagnosis = parsed.diagnosis || "Undetermined Crop Disease";
    newReport.confidence = parsed.confidence || 75;
    newReport.treatment = parsed.treatment || "Consult nearest Rythu Seva Kendra or Agriculture Extension officer.";
    newReport.expertOfficer = defaultOfficer;

    DISEASE_REPORTS.unshift(newReport);

    // Auto trigger alert
    alerts.unshift({
      id: `alert-disease-${Date.now()}`,
      type: "warning",
      category: "Disease",
      message: `Disease detected in your ${crop}: ${newReport.diagnosis} (${newReport.confidence}% confidence). Expert help request opened.`,
      timestamp: new Date().toISOString(),
      smsSent: true,
      voiceAlertAvailable: true
    });

    res.json({ source: "gemini", report: newReport });
  } catch (error: any) {
    console.error("Gemini Disease Diagnosis Error:", error);
    res.status(500).json({ error: "Failed to perform AI disease detection. " + error.message });
  }
});

// 12. Multilingual AI Voice Assistant (supports Hindi, Telugu, Tamil, Marathi, Punjabi, Gujarati, Kannada, Bengali, English)
app.post("/api/voice-assistant", async (req, res) => {
  const { text, language } = req.body;
  const client = getGeminiClient();

  if (!client) {
    // Elegant multilingual mock assistant fallbacks
    let responseText = "Hello! I am Kisan Alert's AI farming assistant. Please configure your Gemini API Key in secrets to activate real-time intelligence.";
    
    if (language === "Hindi") {
      responseText = "नमस्ते! मैं किसान अलर्ट का एआई सहायक हूं। कल बारिश होने की संभावना नहीं है, आप सुबह अपने खेत की सिंचाई कर सकते हैं।";
    } else if (language === "Telugu") {
      responseText = "నమస్తే! నేను కిసాన్ అలర్ట్ ఏఐ అసిస్టెంట్ ని. రేపు వర్షం పడే అవకాశం లేదు, దయచేసి మీ పొలానికి నీరు పెట్టండి.";
    } else if (language === "Tamil") {
      responseText = "வணக்கம்! நான் கிசான் அலர்ட் விவசாய உதவியாளர். நாளை மழை பெய்ய வாய்ப்பில்லை, காலையில் பாசனம் செய்யவும்.";
    } else if (language === "Kannada") {
      responseText = "ನಮಸ್ಕಾರ! ನಾನು ಕಿಸಾನ್ ಅಲರ್ಟ್ ಕೃಷಿ ಸಹಾಯಕ. ನಾಳೆ ಮಳೆಯಾಗುವ ಸಾಧ್ಯತೆಯಿಲ್ಲ, ದಯವಿಟ್ಟು ನೀರಾವರಿ ಮಾಡಿ.";
    } else if (language === "Marathi") {
      responseText = "नमस्कार! मी किसान अलर्ट कृषी सहाय्यक आहे. उद्या पावसाची शक्यता नाही, कृपया शेतीला पाणी द्या.";
    } else if (language === "Punjabi") {
      responseText = "ਸਤਿ ਸ੍ਰੀ ਅਕਾਲ! ਮੈਂ ਕਿਸਾਨ ਅਲਰਟ ਸਹਾਇਕ ਹਾਂ। ਕੱਲ੍ਹ ਮੀਂਹ ਪੈਣ ਦੀ ਉਮੀਦ ਨਹੀਂ ਹੈ, ਕਿਰਪਾ ਕਰਕੇ ਪਾਣੀ ਲਗਾਓ।";
    } else if (language === "Gujarati") {
      responseText = "નમસ્તે! હું કિસાન એલર્ટ એઆઈ સહાયક છું. કાલે વરસાદની કોઈ સંભાવના નથી, સવારે પિયત કરો.";
    } else if (language === "Bengali") {
      responseText = "নমস্কার! আমি কিষাণ অ্যালার্ট এআই সহকারী। আগামীকাল বৃষ্টির সম্ভাবনা নেই, জমিতে জল দিন।";
    }

    return res.json({ source: "mock", responseText, audioUrl: null });
  }

  try {
    const prompt = `You are a warm, highly expert agricultural AI voice assistant named "Kisan Alert" talking directly to an Indian farmer.
User question: "${text}"
Preferred Language: ${language || "English"}

Keep your advice:
1. Extremely practical and simple for a farmer (avoid complex academic jargon).
2. Direct, localized, and polite.
3. Keep it brief (within 2-4 sentences max) as this is spoken out loud.
4. Reply strictly in the language requested ("${language || "English"}"). If Hindi, use Hindi Devanagari script. If Telugu, use Telugu script, etc.`;

    // 1. Generate text response in selected language
    const textResponse = await client.models.generateContent({
      model: "gemini-3.5-flash",
      contents: prompt
    });
    
    const responseText = textResponse.text || "Sorry, I could not understand the query.";

    // 2. Synthesize audio speech in chosen language using gemini-3.1-flash-tts-preview
    let audioUrl: string | null = null;
    try {
      const speechRes = await client.models.generateContent({
        model: "gemini-3.1-flash-tts-preview",
        contents: [{ parts: [{ text: `Say clearly in a supportive, polite tone in ${language}: ${responseText}` }] }],
        config: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: "Kore" } // supportive voice
            }
          }
        }
      });
      const base64Audio = speechRes.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (base64Audio) {
        audioUrl = `data:audio/wav;base64,${base64Audio}`;
      }
    } catch (ttsErr) {
      console.warn("TTS synthesis failed, falling back to text-only mode:", ttsErr);
    }

    res.json({ source: "gemini", responseText, audioUrl });
  } catch (error: any) {
    console.error("Gemini Voice Assistant Error:", error);
    res.status(500).json({ error: "Failed to query Voice Assistant. " + error.message });
  }
});

// 13. Weather & Dry Spell Predictor
app.get("/api/weather", (req, res) => {
  const farmId = req.query.farmId as string || "farm-1";
  
  // Custom weather data based on farm location
  let state = "Andhra Pradesh";
  let temp = 34;
  let condition = "Sunny";
  let rainProb = "5%";
  let drySpellWarning = "Dry spell predicted from July 10 to July 16. Soil Moisture depleting at 0.5% per hour.";

  if (farmId === "farm-2") {
    state = "Punjab";
    temp = 28;
    condition = "Overcast";
    rainProb = "70%";
    drySpellWarning = "No dry spell predicted. Rain showers expected within 24-48 hours. Postpone irrigation to conserve water.";
  } else if (farmId === "farm-3") {
    state = "Maharashtra";
    temp = 36;
    condition = "Partly Cloudy";
    rainProb = "20%";
    drySpellWarning = "Dry weather expected. High heat indices. Maintain consistent moisture levels in Cotton fields.";
  }

  const forecast = [
    { day: "Today", temp: temp, condition, rainProb },
    { day: "Tomorrow", temp: temp + 1, condition: condition === "Sunny" ? "Sunny" : "Scattered Showers", rainProb: condition === "Sunny" ? "10%" : "55%" },
    { day: "Wednesday", temp: temp - 1, condition: "Partly Cloudy", rainProb: "15%" },
    { day: "Thursday", temp: temp, condition: "Sunny", rainProb: "5%" },
    { day: "Friday", temp: temp + 2, condition: "Sunny", rainProb: "0%" }
  ];

  res.json({
    currentTemp: temp,
    condition,
    humidity: 55,
    rainProb,
    drySpellWarning,
    forecast
  });
});

// ==========================================
// VITE DEV SERVER & PRODUCTION ASSETS
// ==========================================

async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[Kisan Alert] Server booting at http://localhost:${PORT}`);
    console.log(`[Kisan Alert] Gemini AI API integration is active: ${isGeminiEnabled}`);
  });
}

startServer();
