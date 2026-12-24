/**
 * Enforces the dependency rules of spec/15-code-architecture.md (ARCH-20).
 * A violation fails `pnpm lint:arch`, and therefore `pnpm check`.
 */
const NOT_TESTS = '\\.(spec|e2e-spec)\\.ts$';
const IPADDR = 'node_modules/ipaddr\\.js/';
const IO_CORE_MODULES =
  '^(node:)?(net|http|https|http2|tls|dgram|dns|dns/promises|fs|fs/promises|child_process|cluster|worker_threads)$';

/**
 * Module sở hữu contract → các module được dùng contract đó (ARCH-12). Không có tên thì bị cấm.
 * Muốn cho thêm module dùng: thêm tên vào đây và ghi quyết định vào spec/02; không được tạo vòng.
 */
const CONTRACT_CONSUMERS = {
  endpoints: ['delivery'],
  ingestion: ['delivery'],
};
const ANY_CONTRACT = '^src/features/[^/]+/contract/[^/]+\\.contract\\.ts$';

/** Mỗi contract một luật: chỉ chính module đó và các module đã khai mới được import. */
const contractConsumerRules = Object.entries(CONTRACT_CONSUMERS).map(([owner, consumers]) => ({
  name: `contract-${owner}-consumers`,
  comment: `ARCH-12: only ${consumers.join(', ')} may use the contract of ${owner}; see CONTRACT_CONSUMERS.`,
  severity: 'error',
  from: {
    path: '^src/(features|adapters/postgres)/',
    pathNot: `^src/(features|adapters/postgres)/(${[owner, ...consumers].join('|')})/`,
  },
  to: { path: `^src/features/${owner}/contract/` },
}));

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'core-depends-on-nothing',
      comment: 'ARCH table: core imports no other area.',
      severity: 'error',
      from: { path: '^src/core/', pathNot: NOT_TESTS },
      to: { path: '^src/(features|adapters|platform|apps)/' },
    },
    {
      name: 'core-no-packages',
      comment: 'ARCH-10: core is pure; no npm packages (framework, DB/Redis clients...).',
      severity: 'error',
      from: { path: '^src/core/', pathNot: NOT_TESTS },
      to: {
        dependencyTypes: ['npm', 'npm-dev', 'npm-optional', 'npm-peer', 'npm-no-pkg', 'npm-unknown'],
        // Ngoại lệ duy nhất (spec/02 ARCH-24): ip-policy.ts dùng thư viện thuần ipaddr.js.
        pathNot: IPADDR,
      },
    },
    {
      name: 'core-ipaddr-only-in-ip-policy',
      comment: 'ARCH-24: ipaddr.js is allowed in core only for core/ip-policy.ts.',
      severity: 'error',
      from: { path: '^src/core/', pathNot: ['^src/core/ip-policy\\.ts$', NOT_TESTS] },
      to: { path: IPADDR },
    },
    {
      name: 'core-no-io-modules',
      comment: 'ARCH-10: core may use pure Node modules (e.g. node:crypto) but no I/O modules.',
      severity: 'error',
      from: { path: '^src/core/' },
      to: { dependencyTypes: ['core'], path: IO_CORE_MODULES },
    },
    // --- Ranh giới module (ARCH-12): port là riêng tư, chỉ contract được mở ra, và chỉ cho module
    // có tên trong CONTRACT_CONSUMERS.
    {
      name: 'features-no-cross-feature',
      comment: 'ARCH-12: a module reaches another module only through its contract, never its ports or use cases.',
      severity: 'error',
      from: { path: '^src/features/([^/]+)/' },
      to: { path: '^src/features/', pathNot: ['^src/features/$1/', ANY_CONTRACT] },
    },
    ...contractConsumerRules,
    {
      name: 'contract-without-consumers',
      comment: 'ARCH-12: this contract is not listed in CONTRACT_CONSUMERS, so no other module may use it.',
      severity: 'error',
      from: { path: '^src/(?:features|adapters/postgres)/([^/]+)/' },
      to: {
        path: '^src/features/[^/]+/contract/',
        pathNot: ['^src/features/$1/', `^src/features/(${Object.keys(CONTRACT_CONSUMERS).join('|')})/`],
      },
    },
    {
      name: 'contract-type-only',
      comment: 'ARCH-12: contracts are imported with `import type`; only apps wires implementations.',
      severity: 'error',
      from: { path: '^src/' },
      to: { path: '^src/features/[^/]+/contract/', dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'contract-exposes-nothing-internal',
      comment: 'ARCH-12: a contract refers only to core types and the opaque Transaction, never to ports or use cases.',
      severity: 'error',
      from: { path: '^src/features/[^/]+/contract/' },
      to: { pathNot: ['^src/core/', '^src/platform/transaction\\.ts$'] },
    },
    {
      name: 'features-no-adapters-or-apps',
      comment: 'ARCH table: features depend on ports, never on adapters or composition roots.',
      severity: 'error',
      from: { path: '^src/features/' },
      to: { path: '^src/(adapters|apps)/' },
    },
    {
      name: 'adapters-only-feature-ports',
      comment: 'ARCH table: adapters import a feature only to implement its ports (*.port.ts) or contracts (*.contract.ts).',
      severity: 'error',
      from: { path: '^src/adapters/' },
      to: { path: '^src/features/', pathNot: '\\.(port|contract)\\.ts$' },
    },
    {
      name: 'adapters-feature-types-only',
      comment: 'ARCH-03: ports hold no running code; a rule shared by an adapter and its fake belongs to core.',
      severity: 'error',
      from: { path: '^src/adapters/' },
      to: { path: '^src/features/', dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'postgres-module-own-feature',
      comment: 'ARCH-16: adapters/postgres/<module> serves features/<module>, plus contracts that module may use.',
      severity: 'error',
      from: { path: '^src/adapters/postgres/([^/]+)/' },
      to: { path: '^src/features/', pathNot: ['^src/features/$1/', ANY_CONTRACT] },
    },
    {
      name: 'postgres-no-cross-module',
      comment: 'ARCH-16: the Postgres code of one module never imports that of another module.',
      severity: 'error',
      from: { path: '^src/adapters/postgres/([^/]+)/' },
      to: { path: '^src/adapters/postgres/[^/]+/', pathNot: '^src/adapters/postgres/$1/' },
    },
    {
      name: 'postgres-shared-knows-no-module',
      comment: 'ARCH-16: files at the root of adapters/postgres (pool, transaction, migrator) serve every module and know none.',
      severity: 'error',
      from: { path: '^src/adapters/postgres/[^/]+\\.ts$', pathNot: NOT_TESTS },
      to: { path: ['^src/features/', '^src/adapters/postgres/[^/]+/'] },
    },
    {
      name: 'http-sender-delivery-only',
      comment: 'ARCH-12: http-sender implements a port of delivery; what it shares with endpoints lives in core.',
      severity: 'error',
      from: { path: '^src/adapters/http-sender/' },
      to: { path: '^src/features/', pathNot: '^src/features/delivery/ports/' },
    },
    {
      name: 'adapters-no-cross-technology-or-apps',
      comment: 'ARCH table: an adapter does not import another technology’s adapter or apps.',
      severity: 'error',
      from: { path: '^src/adapters/([^/]+)/' },
      to: { path: '^src/(adapters|apps)/', pathNot: '^src/adapters/$1/' },
    },
    {
      name: 'platform-no-business',
      comment: 'ARCH table: platform is technical only and imports no other area.',
      severity: 'error',
      from: { path: '^src/platform/', pathNot: '^src/platform/http/' },
      to: { path: '^src/(core|features|adapters|apps)/' },
    },
    {
      name: 'platform-http-no-other-areas',
      comment: 'D-20: platform/http imports no area except core types.',
      severity: 'error',
      from: { path: '^src/platform/http/' },
      to: { path: '^src/(features|adapters|apps)/' },
    },
    {
      name: 'platform-http-no-runtime-core',
      comment: 'D-20: imports from core inside platform/http must be `import type`.',
      severity: 'error',
      from: { path: '^src/platform/http/' },
      to: { path: '^src/core/', dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'apps-no-cross-app',
      comment: 'ARCH table: one process entrypoint never imports another; shared bootstrap helpers live at src/apps root.',
      severity: 'error',
      from: { path: '^src/apps/([^/]+)/' },
      to: { path: '^src/apps/[^/]+/', pathNot: '^src/apps/$1/' },
    },
    {
      name: 'framework-only-in-http-and-apps',
      comment: 'ARCH-11: NestJS may appear only in features/*/http, platform/http (D-20) and apps.',
      severity: 'error',
      from: { path: '^src/', pathNot: ['^src/apps/', '^src/features/[^/]+/http/', '^src/platform/http/', NOT_TESTS] },
      to: { path: '@nestjs/' },
    },
    {
      name: 'no-circular',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.json' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default', 'types'],
      extensions: ['.ts', '.js', '.json'],
    },
  },
};
