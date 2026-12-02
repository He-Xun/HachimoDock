/**
 * [Input] modal activity flag; optional injected invoke/controller for offline tests.
 * [Output] One weather/shared-location line inside the preview modal's feature block:
 *          current shared city + 实时跟随/未配置, an unconfigured guidance sentence,
 *          and 「设置所在城市」 that expands the existing SharedLocationPanel inline
 *          (no second location UI, no shared_location model or wasm_uv changes).
 * [Pos] component node in pc/src/component-center
 * [Sync] If this file changes, update `pc/src/component-center/.folder.md`.
 */

import React, { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { MapPin } from "lucide-react";
import { createSharedLocationController } from "../dashboard/shared-location-model.js";
import SharedLocationPanel from "../dashboard/SharedLocationPanel.jsx";
import Button from "../shell/Button";
import { weatherLocationSummary } from "./weather-location.js";

export default function WeatherLocationRow({ active = true, invokeCommand = invoke, controller: suppliedController }) {
  const [editing, setEditing] = useState(false);
  const controller = useMemo(
    () => suppliedController || createSharedLocationController({ invoke: invokeCommand }),
    [suppliedController, invokeCommand],
  );
  // The inline panel toggles the same controller on (un)mount; re-assert polling afterwards.
  useEffect(() => {
    controller.setActive(active === true);
    return () => controller.setActive(false);
  }, [controller, active, editing]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const summary = weatherLocationSummary(state.snapshot);
  return (
    <div className="component-preview-modal__weather-location" aria-label="天气与共享定位">
      <div className="component-preview-modal__weather-location-line">
        <strong><MapPin size={13} aria-hidden="true" /> 天气与定位</strong>
        <span className="component-preview-modal__weather-location-city">
          {state.snapshot ? summary.city : "读取中…"}
        </span>
        <span
          className={`component-preview-modal__weather-location-badge${summary.configured ? " is-live" : ""}`}
        >{summary.status}</span>
        <Button
          variant="ghost"
          size="small"
          aria-expanded={editing}
          disabled={active !== true}
          onClick={() => setEditing((open) => !open)}
        >
          {editing ? "收起城市设置" : "设置所在城市"}
        </Button>
      </div>
      {!summary.configured && (
        <p className="component-preview-modal__weather-location-hint">
          天气场景需在设备设置中配置所在城市后实时跟随。
        </p>
      )}
      {editing && (
        <SharedLocationPanel active={active} controller={controller} invokeCommand={invokeCommand} />
      )}
    </div>
  );
}
