import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { usesWeatherLocation, weatherLocationSummary } from "./weather-location.js";

const modalSource = readFileSync(new URL("./ComponentPreviewModal.jsx", import.meta.url), "utf8");
const rowSource = readFileSync(new URL("./WeatherLocationRow.jsx", import.meta.url), "utf8");
const helperSource = readFileSync(new URL("./weather-location.js", import.meta.url), "utf8");

test("weather/location line shows only for components whose data involves weather", () => {
  assert.equal(usesWeatherLocation({ dataSource: "location.current" }), true);
  assert.equal(usesWeatherLocation({ dataSource: "weather.current" }), true);
  assert.equal(usesWeatherLocation({ pcApplication: { service: "weather" } }), true);
  assert.equal(usesWeatherLocation({ featureManifest: { features: [{ id: "location.current", label: "读取共享位置", paths: [] }] } }), true);
  assert.equal(usesWeatherLocation({ featureManifest: { features: [{ id: "uv.daily", label: "紫外线指数", paths: [] }] } }), true);
  // WASM 天气组件靠声明文案识别（数据源标签可能为空）。
  assert.equal(usesWeatherLocation({ name: "天气时钟", goal: "整点报时" }), true);
  assert.equal(usesWeatherLocation({ name: "像素窗景", goal: "窗外像素风景随天气变化" }), true);
  assert.equal(usesWeatherLocation({ dashboard: { note: "看一眼今天的天气" } }), true);
});

test("non-weather components keep the modal unchanged", () => {
  assert.equal(usesWeatherLocation(null), false);
  assert.equal(usesWeatherLocation({}), false);
  assert.equal(usesWeatherLocation({ dataSource: "stocks.watchlist" }), false);
  assert.equal(usesWeatherLocation({ dataSource: "todos.upcoming" }), false);
  // 「城市」不触发：城市电台不是天气组件。
  assert.equal(usesWeatherLocation({ featureManifest: { features: [{ id: "radio", label: "收听城市电台", paths: [] }] } }), false);
  assert.equal(usesWeatherLocation({ name: "城市电台", goal: "听见一座城市" }), false);
});

test("summary answers both states in one line", () => {
  const manual = {
    mode: "manual", status: "ready", source: "manual", city: "北京", region: "", country: "",
    lat: 39.9, lon: 116.4, updatedAt: 1, expiresAt: null,
  };
  assert.deepEqual(weatherLocationSummary(manual), { configured: true, city: "北京", status: "实时跟随" });
  assert.deepEqual(weatherLocationSummary(null), { configured: false, city: "未设置", status: "未配置" });
  assert.deepEqual(
    weatherLocationSummary({ ...manual, mode: "off", status: "off", source: null, city: "", lat: null, lon: null }),
    { configured: false, city: "未设置", status: "未配置" },
  );
});

test("modal shows the row inside 功能与数据来源 without regressing mappings", () => {
  assert.match(modalSource, /<section aria-label="功能与数据来源">/);
  assert.match(modalSource, /usesWeatherLocation\(component\) && <WeatherLocationRow/);
  assert.match(modalSource, /import WeatherLocationRow from "\.\/WeatherLocationRow\.jsx"/);
  // 既有功能不回退：按键映射、试玩、恢复默认。
  assert.match(modalSource, /onResetBindings/);
  assert.match(modalSource, /恢复默认/);
  assert.match(modalSource, /WasmComponentPreview/);
});

test("row reuses the SharedLocationPanel UI and guides the unconfigured state", () => {
  assert.match(rowSource, /import SharedLocationPanel from "\.\.\/dashboard\/SharedLocationPanel\.jsx"/);
  assert.match(rowSource, /<SharedLocationPanel active=\{active\} controller=\{controller\}/);
  assert.match(rowSource, /设置所在城市/);
  assert.match(rowSource, /天气场景需在设备设置中配置所在城市后实时跟随。/);
  // 两态文案在 weather-location.js 的摘要函数中（下方静态断言 + 上方 summary 测试）。
  assert.match(helperSource, /实时跟随/);
  assert.match(helperSource, /未设置/);
  assert.match(helperSource, /未配置/);
  // 不重造定位 UI、不绕过 shared_location 命令边界。
  assert.doesNotMatch(rowSource, /shared_location_suggest|shared_location_configure/);
  assert.doesNotMatch(rowSource, /role="combobox"/);
});
