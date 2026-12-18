import DashboardShell from "@/components/DashboardShell";
import { WebThemeProvider } from "@/context/ThemeContext";
import { WebSocketProvider } from "@/context/WebSocketContext";

export default function HomePage() {
  return (
    <WebThemeProvider>
      <WebSocketProvider>
        <DashboardShell />
      </WebSocketProvider>
    </WebThemeProvider>
  );
}
