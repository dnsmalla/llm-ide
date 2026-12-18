// The AI Office's lazy entry. The screen itself stays CSS-free so its server-render test can import
// it; the stylesheets travel with this chunk (meeting.css holds the shared AgentDialog's modal/form
// classes and settings.css the kit's input and .st-root scale).
import "./office.css";
import "../meeting/meeting.css";
import "../settings/settings.css";
export { OfficeScreen as default } from "./OfficeScreen.tsx";
