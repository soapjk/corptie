import test from "node:test";
import assert from "node:assert/strict";
import { detailMigrationConfiguration } from "../src/application/detailMigrationConfiguration.mjs";
import { detailCapabilitiesUpdate, DetailDocumentService } from "../src/application/detailDocumentService.mjs";

test("application migration registers read/native editors on both hosts but preview cannot execute writes", () => {
  for (const developmentPreview of [true, false]) {
    const config = detailMigrationConfiguration({ developmentPreview });
    assert.equal(config.richReadEnabled, true);
    assert.equal(config.richNativeEditorsEnabled, true);
    assert.equal(config.richWritesEnabled, !developmentPreview);
    assert.equal(config.detailWritesAllowed, !developmentPreview);
    assert.equal(Object.isFrozen(config), true);
    // No catalog/command is advertised until every real read port exists.
    const service = new DetailDocumentService({}, config);
    assert.deepEqual(service.deliveryCapabilities(), {schemaVersion: 2, catalogs: [
      {id: "native-v2", requiredCapabilities: [], writes: false, pagination: false}
    ]});
  }
  for (const developmentPreview of [undefined, null, "false", 0]) {
    assert.throws(() => detailMigrationConfiguration({ developmentPreview }), /CONFIGURATION_REQUIRED/);
  }
});

test("detail negotiation identifies the endpoint that needs an update without involving Cloud", () => {
  const update = {code:"UPDATE_REQUIRED", feature:"sessions.detail"};
  assert.equal(detailCapabilitiesUpdate("application/json; corptie-detail-capabilities=2"), null);
  assert.deepEqual(detailCapabilitiesUpdate("application/json"), {...update, target:"client", required:2});
  assert.deepEqual(detailCapabilitiesUpdate("application/json; corptie-detail-capabilities=3"), {...update, target:"backend", required:3});
  assert.throws(() => detailCapabilitiesUpdate("text/plain"), {code:"DETAIL_CATALOG_UNSUPPORTED"});
});
