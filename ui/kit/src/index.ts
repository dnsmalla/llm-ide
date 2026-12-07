// @llmide/ui-kit: shared accessible components. Import "@llmide/ui-kit/styles.css" once
// (tokens + aliases + component styles) and set data-theme via applyTheme().
export { THEMES, DEFAULT_THEME_ID, isThemeId, applyTheme, type ThemeId } from "./theme";
export * from "./icons";
export { useDialogFocus } from "./components/useDialogFocus";
export { Button } from "./components/Button";
export { ErrorText } from "./components/ErrorText";
export { Field } from "./components/Field";
export { Form } from "./components/Form";
export { isImeKey, ImeGuard, IME_COMMIT_WINDOW_MS } from "./ime";
export { InlineConfirm } from "./components/InlineConfirm";
export { Chip } from "./components/Chip";
export { EditorTabBar, tabAccessibleName, tabKeyTarget, type EditorTab } from "./components/EditorTabBar";
export { FileTreeRow, type GitStatus } from "./components/FileTreeRow";
export { LibrarySidebar, SelectItemEmpty } from "./components/LibrarySidebar";
export { ResizableDivider, clampWidth, dragWidth, keyWidth } from "./components/ResizableDivider";
export { SectionChromeBar, type SectionToggle } from "./components/SectionChromeBar";
export { SettingsSectionCard } from "./components/SettingsSectionCard";
export { StatusBanner, type Severity } from "./components/StatusBanner";
export { windowRange, scrollToReveal, type WindowInput, type WindowRange } from "./windowing";
export { toHex, sha256HexAsync, fnv1a32Hex } from "./sha256";
