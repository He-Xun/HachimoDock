// 天气/共享定位信息行的显示判定与文案。纯函数：只读组件声明与数据源标签，
// 不访问位置服务、网络或安装状态；shared_location 模型层不在这里改写。
import { describeSharedLocation } from "../dashboard/shared-location-model.js";

// 数据源标签与功能清单 id/label 的天气定位信号。
const SOURCE_TAG = /天气|气象|位置|weather|forecast|location|(^|[^a-z])uv([^a-z]|$)/i;
const FEATURE_LABEL_TAG = /天气|气象|位置|weather/i;
// 名称/目标/画面文案只认明确的天气词，避免「听见一座城市」这类非天气组件误触发。
const TEXT_TAG = /天气|气象|weather/i;

export function usesWeatherLocation(component) {
  if (!component) return false;
  if (component.pcApplication?.service === "weather") return true;
  const source = typeof component.dataSource === "string" ? component.dataSource : "";
  if (source === "location.current" || SOURCE_TAG.test(source)) return true;
  const rows = component.featureManifest?.features;
  if (Array.isArray(rows) && rows.some((row) => row && (
    SOURCE_TAG.test(String(row.id ?? "")) || FEATURE_LABEL_TAG.test(String(row.label ?? ""))
  ))) return true;
  return TEXT_TAG.test([component.name, component.goal,
    component.dashboard?.title, component.dashboard?.headline, component.dashboard?.note]
    .filter(Boolean).join("\n"));
}

// 两态摘要：已配置（城市名 + 实时跟随）/ 未配置（未设置 + 未配置）。
export function weatherLocationSummary(snapshot) {
  const location = describeSharedLocation(snapshot);
  return {
    configured: location.available,
    city: location.available ? snapshot.city : "未设置",
    status: location.available ? "实时跟随" : "未配置",
  };
}
