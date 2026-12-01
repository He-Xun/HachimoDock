import React from "react";
import { createRoot } from "react-dom/client";
import AppearanceCommunity from "../../src/AppearanceCommunity.jsx";

const root = createRoot(document.getElementById("root"));
root.render(<AppearanceCommunity tab="mine" settings={{}} refreshLocal={async () => {}}
  localItems={window.localFixture} />);
