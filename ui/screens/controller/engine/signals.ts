// The controller's busy/finished channels live in the shell so shared screens do not import
// the Controller feature. This module remains the controller's local name for them.
export { controllerBusy, setControllerBusy, subscribeControllerBusy, noteControllerRunFinished, onControllerRunFinished } from "../../shell/controller-busy.ts";
