// src/services/placesApi.js

function getDistanceInKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * (Math.PI / 180);
  const dLon = (lon2 - lon1) * (Math.PI / 180);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * (Math.PI / 180)) *
      Math.cos(lat2 * (Math.PI / 180)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

export async function searchNearbyPlaces(searchQuery, locationString = "", intentData = null) {
  if (!searchQuery) return [];

  const keysString = import.meta.env.VITE_GMAPS_API_KEYS;
  if (!keysString) {
    console.warn("Missing VITE_GMAPS_API_KEYS in .env.local");
    return [];
  }

  const apiKey = keysString.split(/[,\s]+/).filter(Boolean)[0];

  let anchorLat = null;
  let anchorLng = null;
  const coordsMatch = String(locationString || "").match(/(-?\d+\.\d+)[^\d-]+(-?\d+\.\d+)/);

  if (coordsMatch) {
    anchorLat = parseFloat(coordsMatch[1]);
    anchorLng = parseFloat(coordsMatch[2]);
  }

  const cleanQuery = searchQuery.trim();
  let searchRadius = 15000; // Default 15km bias radius
  let useDistanceRanking = false;

  // ==========================================================
  // SMART QUERY & RANKING ADJUSTMENT
  // ==========================================================
  if (intentData) {
    const qType = (intentData.queryType || intentData.QueryType || "").toLowerCase();
    const locIntent = String(
      intentData.locationIntent || intentData.LocationIntent || intentData.viewportStatus || ""
    ).toUpperCase();
    const boundaryHighlight = String(
      intentData.boundaryHighlight || intentData.explicitLocationModifier || ""
    ).trim();

    const isChainOrCategory =
      qType.includes("chain") || qType.includes("category") || qType.includes("business");
    const isExplicitLoc =
      locIntent.includes("EXPLICIT") ||
      (boundaryHighlight !== "" &&
        boundaryHighlight.toLowerCase() !== "null" &&
        boundaryHighlight.toLowerCase() !== "none");

    // Expand bias radius to 50km for stripped chain/category searches
    if (isChainOrCategory && intentData.isLocationStripped) {
      searchRadius = 50000;
    }

    // For proximity / non-explicit chain or category queries, rank strictly by DISTANCE
    if (!isExplicitLoc && isChainOrCategory) {
      useDistanceRanking = true;
    }
  }

  const url = "https://places.googleapis.com/v1/places:searchText";
  const requestBody = {
    textQuery: cleanQuery,
    pageSize: 20,
  };

  if (useDistanceRanking && anchorLat !== null && anchorLng !== null) {
    requestBody.rankPreference = "DISTANCE";
  }

  // Pass coordinates explicitly into locationBias so Google prioritizes true proximity
  if (anchorLat !== null && anchorLng !== null) {
    requestBody.locationBias = {
      circle: {
        center: { latitude: anchorLat, longitude: anchorLng },
        radius: searchRadius,
      },
    };
  }

  console.log("========== GOOGLE MAPS QUERY ==========");
  console.log(
    "Query sent to Maps API:",
    requestBody.textQuery,
    "| Rank:",
    requestBody.rankPreference || "RELEVANCE"
  );
  console.log("=======================================");

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": apiKey,
        // Include places.id so identically named chain branches (e.g. multiple "KFC" stores) are never merged as duplicates
        "X-Goog-FieldMask":
          "places.id,places.displayName,places.formattedAddress,places.location,places.primaryTypeDisplayName,places.types,places.businessStatus",
      },
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      console.warn(`Google Places API Error (${response.status}):`, errText);
      return [];
    }

    const data = await response.json();
    const processedResults = [];

    for (const place of data.places || []) {
      const placeLat = place.location?.latitude;
      const placeLng = place.location?.longitude;

      let distanceKm = null;
      if (anchorLat !== null && anchorLng !== null && placeLat != null && placeLng != null) {
        distanceKm = getDistanceInKm(anchorLat, anchorLng, placeLat, placeLng);
      }

      // Keep the hard limit consistent with Step 2 rules
      if (distanceKm !== null && distanceKm > 50) continue;

      const safeDistance =
        distanceKm !== null ? `${distanceKm.toFixed(2)} km` : "Distance unavailable";
      const safeLatLng =
        placeLat != null && placeLng != null ? `${placeLat}, ${placeLng}` : "0.0, 0.0";

      // Extract and format the business category
      const primaryType = place.primaryTypeDisplayName?.text;
      const fallbackType = place.types?.[0]?.replace(/_/g, " ") || "";
      let category = primaryType || fallbackType || "Uncategorized";
      category = category.charAt(0).toUpperCase() + category.slice(1);

      processedResults.push({
        id: place.id || null,
        place_id: place.id || null,
        name: place.displayName?.text || "Unknown Name",
        category,
        address: place.formattedAddress || "No address provided",
        latLng: safeLatLng,
        lat_lng: safeLatLng,
        distanceFromUser: safeDistance,
        businessStatus: place.businessStatus || "OPERATIONAL",
        rawDistance: distanceKm !== null ? distanceKm : 999, // Used for sorting
        lat: placeLat,
        lng: placeLng,
      });
    }

    // Sort results by actual physical proximity (nearest first)
    processedResults.sort((a, b) => a.rawDistance - b.rawDistance);

    // ==========================================================
    // SMART PROXIMITY FILTER: Drop duplicate pins at the exact same spot
    // ==========================================================
    const filteredResults = [];
    const DEDUPLICATION_THRESHOLD_KM = 0.015; // 15 meters threshold

    for (const candidate of processedResults) {
      let isTooClose = false;

      for (const accepted of filteredResults) {
        if (
          candidate.lat != null &&
          candidate.lng != null &&
          accepted.lat != null &&
          accepted.lng != null
        ) {
          const separationKm = getDistanceInKm(
            accepted.lat,
            accepted.lng,
            candidate.lat,
            candidate.lng
          );
          if (separationKm < DEDUPLICATION_THRESHOLD_KM) {
            isTooClose = true;
            break;
          }
        }
      }

      if (!isTooClose) {
        filteredResults.push(candidate);
      }
    }

    // Return up to 20 distinct, non-overlapping results
    return filteredResults.slice(0, 20).map((place, index) => ({
      rank: index + 1,
      ...place,
    }));
  } catch (error) {
    console.error("Google Fetch Error:", error);
    return [];
  }
}