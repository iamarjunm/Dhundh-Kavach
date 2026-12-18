import DashboardShell from "@/components/DashboardShell";
import { WebSocketProvider } from "@/context/WebSocketContext";

export default function HomePage() {
  return (
    <WebSocketProvider>
      <DashboardShell />
    </WebSocketProvider>
  );
}
