const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);

// Expo sustituye estos indicadores al compilar. Separar las transformaciones
// impide que una exportación reutilice los RPC habilitados en la anterior.
const offlineFlags = [
  process.env.EXPO_PUBLIC_OFFLINE_PULL_DELTA,
  process.env.EXPO_PUBLIC_OFFLINE_SUBSCRIPTION_VERSIONS,
  process.env.EXPO_PUBLIC_OFFLINE_MOVEMENT_VERSIONS,
].map(value => value === "1" ? "1" : "0").join("");
config.cacheVersion = `${config.cacheVersion}-offline-${offlineFlags}`;

module.exports = config;
