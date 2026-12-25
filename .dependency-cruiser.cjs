/**
 * Enforces the dependency rules of spec/15-code-architecture.md (ARCH-20).
 * A violation fails `pnpm lint:arch`, and therefore `pnpm check`.
 */
const NOT_TESTS = '\\.(spec|e2e-spec)\\.ts$';
const IPADDR = 'node_modules/ipaddr\\.js/';
const IO_CORE_MODULES =
  '^(node:)?(net|http|https|http2|tls|dgram|dns|dns/promises|fs|fs/promises|child_process|cluster|worker_threads|process)$';
const NPM_PACKAGES = ['npm', 'npm-dev', 'npm-optional', 'npm-peer', 'npm-no-pkg', 'npm-unknown'];

/**
 * Module sở hữu contract → các module được dùng contract đó (ARCH-12). Không có tên thì bị cấm.
 * Muốn cho thêm module dùng: thêm tên vào đây và ghi quyết định vào spec/02; không được tạo vòng.
 */
const CONTRACT_CONSUMERS = {
  endpoints: ['delivery'],
  ingestion: ['delivery'],
};
const ANY_CONTRACT = '^src/features/[^/]+/contract/[^/]+\\.contract\\.ts$';
/** Adapter riêng của từng module: `features/<module>/adapters/<công nghệ>/`. */
const MODULE_ADAPTERS = '^src/features/[^/]+/adapters/';
/** Phần nghiệp vụ của module: không biết HTTP, database hay thư viện ngoài (ARCH-06). */
const MODULE_LOGIC = '^src/features/[^/]+/(domain|use-cases|ports|contract)/';

/** Đường đi vòng đầu tiên trong đồ thị `module → các module`, vd `['a', 'b', 'a']`; không có thì null. */
function findCycle(graph, path = []) {
  const last = path.at(-1);
  if (path.indexOf(last) !== path.length - 1) return path.slice(path.indexOf(last));
  for (const next of path.length === 0 ? Object.keys(graph) : (graph[last] ?? [])) {
    const cycle = findCycle(graph, [...path, next]);
    if (cycle) return cycle;
  }
  return null;
}

// Contract chỉ chứa kiểu nên luật `no-circular` (tính theo file) không thấy được vòng giữa hai module.
const consumerCycle = findCycle(CONTRACT_CONSUMERS);
if (consumerCycle) {
  throw new Error(`CONTRACT_CONSUMERS has a cycle (ARCH-12): ${consumerCycle.join(' -> ')}`);
}

/** Mỗi contract một luật: chỉ chính module đó và các module đã khai mới được import. */
const contractConsumerRules = Object.entries(CONTRACT_CONSUMERS).map(([owner, consumers]) => ({
  name: `contract-${owner}-consumers`,
  comment: `ARCH-12: only ${consumers.join(', ')} may use the contract of ${owner}; see CONTRACT_CONSUMERS.`,
  severity: 'error',
  from: {
    path: '^src/features/',
    pathNot: `^src/features/(${[owner, ...consumers].join('|')})/`,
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
        dependencyTypes: NPM_PACKAGES,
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
      comment: 'ARCH-12: a module reaches another module only through its contract, never its ports, use cases or adapters.',
      severity: 'error',
      from: { path: '^src/features/([^/]+)/' },
      to: { path: '^src/features/', pathNot: ['^src/features/$1/', ANY_CONTRACT] },
    },
    ...contractConsumerRules,
    {
      name: 'contract-without-consumers',
      comment: 'ARCH-12: this contract is not listed in CONTRACT_CONSUMERS, so no other module may use it.',
      severity: 'error',
      from: { path: '^src/features/([^/]+)/' },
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
      name: 'features-no-apps',
      comment: 'ARCH table: features never depend on composition roots.',
      severity: 'error',
      from: { path: '^src/features/' },
      to: { path: '^src/apps/' },
    },
    // --- Các tầng trong một module (ARCH-06): http → use-cases → ports, domain. Mọi thứ nằm cạnh nhau
    // trong cùng thư mục module nên hướng phụ thuộc phải do lint giữ.
    {
      name: 'module-domain-pure',
      comment: 'ARCH-06: the domain of a module imports core and itself only.',
      severity: 'error',
      from: { path: '^src/features/([^/]+)/domain/', pathNot: NOT_TESTS },
      to: { path: '^src/', pathNot: ['^src/core/', '^src/features/$1/domain/'] },
    },
    {
      name: 'module-ports-know-no-caller',
      comment: 'ARCH-06: ports and contracts are called by use cases, never the other way round.',
      severity: 'error',
      from: { path: '^src/features/[^/]+/(ports|contract)/' },
      to: { path: '^src/features/[^/]+/use-cases/' },
    },
    {
      name: 'module-logic-no-http',
      comment: 'ARCH-06: only http/ and apps know about HTTP; a use case must work from any entrypoint (D-12).',
      severity: 'error',
      from: { path: '^src/features/[^/]+/(domain|use-cases|ports|contract|adapters)/', pathNot: NOT_TESTS },
      to: { path: ['^src/features/[^/]+/http/', '^src/platform/http/'] },
    },
    {
      name: 'module-logic-no-packages',
      comment: 'ARCH-06: domain, use cases, ports and contracts use no npm package; wrap it in an adapter.',
      severity: 'error',
      from: { path: MODULE_LOGIC, pathNot: NOT_TESTS },
      to: { dependencyTypes: NPM_PACKAGES },
    },
    {
      name: 'module-logic-no-io-modules',
      comment: 'ARCH-06: domain, use cases, ports and contracts do no network or file I/O; go through a port.',
      severity: 'error',
      from: { path: MODULE_LOGIC, pathNot: NOT_TESTS },
      to: { dependencyTypes: ['core'], path: IO_CORE_MODULES },
    },
    {
      name: 'use-cases-no-cross-use-case',
      comment: 'ARCH-07: a use case never calls another one; share a rule through domain or a helper file.',
      severity: 'error',
      from: { path: '^src/features/[^/]+/use-cases/', pathNot: NOT_TESTS },
      to: { path: '\\.use-case\\.ts$' },
    },
    {
      name: 'http-no-ports',
      comment: 'ARCH-07, ARCH-25: http calls use cases, never a store; the types it shows live in domain or next to the use case.',
      severity: 'error',
      from: { path: '^src/features/[^/]+/http/' },
      to: { path: '^src/features/[^/]+/ports/' },
    },
    {
      name: 'controllers-no-contracts',
      comment: 'ARCH-07: a controller calls use cases, never a contract directly.',
      severity: 'error',
      from: { path: '^src/features/[^/]+/http/.+\\.controller\\.ts$' },
      to: { path: '^src/features/[^/]+/contract/' },
    },
    {
      name: 'module-logic-no-adapters',
      comment: 'ARCH-01: use cases, ports, contracts and http know ports only; even the adapters of their own module are wired by apps.',
      severity: 'error',
      from: { path: '^src/features/', pathNot: MODULE_ADAPTERS },
      to: { path: ['^src/adapters/', MODULE_ADAPTERS] },
    },
    {
      name: 'module-adapters-only-ports',
      comment: 'ARCH table: an adapter implements ports (*.port.ts) or contracts (*.contract.ts) and may apply domain rules; it never calls use cases or http.',
      severity: 'error',
      from: { path: MODULE_ADAPTERS },
      to: { path: '^src/features/', pathNot: ['\\.(port|contract)\\.ts$', '^src/features/[^/]+/domain/', MODULE_ADAPTERS] },
    },
    {
      name: 'module-adapters-types-only',
      comment: 'ARCH-03: ports hold no running code; a rule shared by an adapter and its fake belongs to domain.',
      severity: 'error',
      from: { path: MODULE_ADAPTERS },
      to: { path: '\\.(port|contract)\\.ts$', dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'adapters-shared-know-no-module',
      comment: 'ARCH-01: src/adapters holds only what several modules share (pool, transaction, migrator, DNS) and knows none of them.',
      severity: 'error',
      from: { path: '^src/adapters/' },
      to: { path: '^src/(features|apps)/' },
    },
    {
      name: 'adapters-no-cross-technology',
      comment: 'ARCH table: an adapter does not import an adapter of another technology.',
      severity: 'error',
      from: { path: '^src/(?:adapters|features/[^/]+/adapters)/([^/]+)/' },
      to: {
        path: '^src/(?:adapters|features/[^/]+/adapters)/',
        pathNot: '^src/(?:adapters|features/[^/]+/adapters)/$1/',
      },
    },
    {
      name: 'pg-only-in-postgres-adapters',
      comment: 'ARCH-16: only Postgres adapters talk to the database; apps only create the pool and pass it on.',
      severity: 'error',
      from: { path: '^src/', pathNot: ['^src/(?:adapters|features/[^/]+/adapters)/postgres/', '^src/apps/'] },
      to: { path: 'node_modules/(?:@types/)?pg/' },
    },
    {
      name: 'redis-only-in-redis-adapters',
      comment: 'D-03, D-30: only Redis adapters talk to Redis, so that another queue can replace it by adding adapters.',
      severity: 'error',
      from: { path: '^src/', pathNot: '^src/(?:adapters|features/[^/]+/adapters)/redis/' },
      to: { path: 'node_modules/(?:redis|@redis/[^/]+)/' },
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
    // Công cụ đứng ngoài hệ thống và kiểm nó qua HTTP. Dùng chung code (vd hàm ký) thì cả hai cùng sai
    // mà bài kiểm vẫn xanh.
    {
      name: 'tools-independent-of-src',
      comment: 'D-27: tools check the system from outside; they never share its code.',
      severity: 'error',
      from: { path: '^tools/' },
      to: { path: '^(src|test)/' },
    },
    {
      name: 'src-knows-no-tools',
      comment: 'D-27: the system never depends on its test tools.',
      severity: 'error',
      from: { path: '^src/' },
      to: { path: '^tools/' },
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
