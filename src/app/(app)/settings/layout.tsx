import { PageHeader } from "@/components/app/page-header";
import { SettingsTabs } from "@/components/app/settings-tabs";

export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="space-y-6">
      <PageHeader title="Settings" className="mb-4 lg:mb-4" />
      <SettingsTabs />
      {children}
    </div>
  );
}
