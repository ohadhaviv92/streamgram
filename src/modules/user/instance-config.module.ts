import { Global, Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { AddonManifestExportService } from "./addon-manifest-export.service";
import { InstanceConfigService } from "./instance-config.service";

@Global()
@Module({
  imports: [ConfigModule],
  providers: [InstanceConfigService, AddonManifestExportService],
  exports: [InstanceConfigService, AddonManifestExportService],
})
export class InstanceConfigModule {}
