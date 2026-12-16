CREATE INDEX `router_host_ip_ts` ON `router_host` (`ip`,`ts`);--> statement-breakpoint
CREATE INDEX `router_intf_role_ts` ON `router_intf_sample` (`role`,`ts`);