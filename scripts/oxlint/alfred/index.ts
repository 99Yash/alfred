import { eslintCompatPlugin } from "@oxlint/plugins";

import { aiCallNeedsAbortSignalRule } from "./rules/ai-call-needs-abort-signal.ts";
import { handRolledKeyGuardRule } from "./rules/hand-rolled-key-guard.ts";
import { logCaughtErrorUnderErrRule } from "./rules/log-caught-error-under-err.ts";
import { motionSafeVariantAnimateRule } from "./rules/motion-safe-variant-animate.ts";
import { noBrandMintOutsideOwnerRule } from "./rules/no-brand-mint-outside-owner.ts";
import { noConditionalMotionRefRule } from "./rules/no-conditional-motion-ref.ts";
import { noConstantsReExportRule } from "./rules/no-constants-re-export.ts";
import { noDashInWebCopyRule } from "./rules/no-dash-in-web-copy.ts";
import { noDeltaClassUtilityCollisionRule } from "./rules/no-delta-class-utility-collision.ts";
import { noExportedHasherRule } from "./rules/no-exported-hasher.ts";
import { noFunctionWrapperShimRule } from "./rules/no-function-wrapper-shim.ts";
import { noModuleScopeDbCallRule } from "./rules/no-module-scope-db-call.ts";
import { noNeverSentinelBindingRule } from "./rules/no-never-sentinel-binding.ts";
import { noRawBullmqQueueRule } from "./rules/no-raw-bullmq-queue.ts";
import { noSwallowedCatchRule } from "./rules/no-swallowed-catch.ts";
import { noTypeAliasShimRule } from "./rules/no-type-alias-shim.ts";
import { noTypeReExportShimRule } from "./rules/no-type-re-export-shim.ts";
import { noUnionEnumWithoutDefaultRule } from "./rules/no-union-enum-without-default.ts";
import { requiredExecutorParamRule } from "./rules/required-executor-param.ts";
import { sha256OverJsonStringifyRule } from "./rules/sha256-over-json-stringify.ts";
import { switchLiteralNeedsDefaultRule } from "./rules/switch-literal-needs-default.ts";
import { transitionNamesIndividualTransformRule } from "./rules/transition-names-individual-transform.ts";

/**
 * Alfred's own lint rules: first-party source, unlike the vendored anti-slop
 * set beside it. ./README.md says what belongs here and how a rule is proven.
 */
const alfredPlugin = eslintCompatPlugin({
  meta: { name: "alfred" },
  rules: {
    "ai-call-needs-abort-signal": aiCallNeedsAbortSignalRule,
    "hand-rolled-key-guard": handRolledKeyGuardRule,
    "log-caught-error-under-err": logCaughtErrorUnderErrRule,
    "motion-safe-variant-animate": motionSafeVariantAnimateRule,
    "no-brand-mint-outside-owner": noBrandMintOutsideOwnerRule,
    "no-conditional-motion-ref": noConditionalMotionRefRule,
    "no-constants-re-export": noConstantsReExportRule,
    "no-dash-in-web-copy": noDashInWebCopyRule,
    "no-delta-class-utility-collision": noDeltaClassUtilityCollisionRule,
    "no-exported-hasher": noExportedHasherRule,
    "no-function-wrapper-shim": noFunctionWrapperShimRule,
    "no-module-scope-db-call": noModuleScopeDbCallRule,
    "no-never-sentinel-binding": noNeverSentinelBindingRule,
    "no-raw-bullmq-queue": noRawBullmqQueueRule,
    "no-swallowed-catch": noSwallowedCatchRule,
    "no-type-alias-shim": noTypeAliasShimRule,
    "no-type-re-export-shim": noTypeReExportShimRule,
    "no-union-enum-without-default": noUnionEnumWithoutDefaultRule,
    "required-executor-param": requiredExecutorParamRule,
    "sha256-over-json-stringify": sha256OverJsonStringifyRule,
    "switch-literal-needs-default": switchLiteralNeedsDefaultRule,
    "transition-names-individual-transform": transitionNamesIndividualTransformRule,
  },
});

export default alfredPlugin;
