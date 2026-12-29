import { ISOLATION_MODE_CONVERSION_MARKET_ID_MAP } from '@dolomite-exchange/zap-sdk';
import sleep from '@dolomite-exchange/zap-sdk/dist/__tests__/helpers/sleep';
import v8 from 'v8';
// eslint-disable-next-line
import '../src/lib/env';

import { getDolomiteRiskParams } from './clients/dolomite';
import { NOTIFI_ENVIRONMENTS } from './clients/notifi';
import { SUBGRAPH_URLS } from './clients/subgraph';
import { getSubgraphBlockNumber } from './helpers/block-helper';
import { dolomite, initializeDolomiteLiquidations, liquidatorProxyV6, loadAccounts } from './helpers/web3';
import DolomiteLiquidator from './lib/dolomite-liquidator';
import GasPriceUpdater from './lib/gas-price-updater';
import {
  checkBigNumber, checkBigNumberAndGreaterThan,
  checkBigNumberAndGreaterThanOrEqual,
  checkBooleanValue,
  checkConditionally,
  checkDuration,
  checkEnumValue,
  checkEthereumAddress,
  checkExists,
  checkJsNumber,
  checkLiquidationModeConditionally,
  checkMarketIdList,
  checkPrivateKey,
} from './lib/invariants';
import { getLiquidationMode, LiquidationMode } from './lib/liquidation-mode';
import Logger from './lib/logger';
import NotifiPositionHealthPublisher from './lib/notifi-position-health-publisher';
import AccountStore from './stores/account-store';
import AsyncActionRetryStore from './stores/async-action-retry-store';
import AsyncActionStore from './stores/async-action-store';
import BalanceStore from './stores/balance-store';
import BlockStore from './stores/block-store';
import GlvLiquidityStore from './stores/glv-liquidity-store';
import LiquidationStore from './stores/liquidation-store';
import MarketStore from './stores/market-store';
import RiskParamsStore from './stores/risk-params-store';

checkDuration('ACCOUNT_POLL_INTERVAL_MS', 1000);
checkEthereumAddress('ACCOUNT_WALLET_ADDRESS');
checkPrivateKey('ACCOUNT_WALLET_PRIVATE_KEY');
checkBooleanValue('ASYNC_ACTIONS_ENABLED');
checkDuration('ASYNC_ACTIONS_KEY_EXPIRATION_SECONDS', 1, /* isMillis = */ false);
checkDuration('ASYNC_ACTIONS_POLL_INTERVAL_MS', 1000);
checkDuration('BALANCE_POLL_INTERVAL_MS', 1000);
checkDuration('BLOCK_POLL_INTERVAL_MS', 1000);
checkLiquidationModeConditionally(
  LiquidationMode.Simple,
  () => checkMarketIdList('COLLATERAL_PREFERENCES', 1),
);
checkBigNumber('DOLOMITE_ACCOUNT_NUMBER');
checkExists('ETHEREUM_NODE_URL');
checkBooleanValue('EXPIRATIONS_ENABLED');
checkDuration('EXPIRED_ACCOUNT_DELAY_SECONDS', 0, /* isMillis = */ false);
checkBooleanValue('GAS_ESTIMATION_ENABLED');
checkBigNumber('GAS_PRICE_ADDITION_WEI');
checkBigNumberAndGreaterThan('GAS_PRICE_MULTIPLIER', '0');
checkBigNumber('GAS_PRICE_POLL_INTERVAL_MS');
checkBooleanValue('GAS_SPIKE_PROTECTION');
checkBigNumber('GAS_SPIKE_THRESHOLD_USD');
checkBooleanValue('GLV_LIQUIDITY_POLL_ENABLED');
checkDuration('GLV_LIQUIDITY_POLL_INTERVAL_MS', 1_000);
checkConditionally(!!process.env.IGNORED_MARKETS, () => checkMarketIdList('IGNORED_MARKETS', 0));
checkBigNumber('INITIAL_GAS_PRICE_WEI');
checkDuration('LIQUIDATE_POLL_INTERVAL_MS', 1000);
checkDuration('LIQUIDATION_KEY_EXPIRATION_SECONDS', 1, /* isMillis = */ false);
checkBooleanValue('LIQUIDATIONS_ENABLED');
checkDuration('MARKET_POLL_INTERVAL_MS', 1000);
checkBigNumber('MIN_ACCOUNT_COLLATERALIZATION');
checkBigNumberAndGreaterThanOrEqual('MIN_VALUE_LIQUIDATED', '1000000000000000000000000'); // 1e24
checkBigNumberAndGreaterThanOrEqual('MIN_VALUE_LIQUIDATED_FOR_GENERIC_SELL', process.env.MIN_VALUE_LIQUIDATED!);
checkJsNumber('NETWORK_ID');
checkBooleanValue('NOTIFI_ENABLED');
checkConditionally(process.env.NOTIFI_ENABLED === 'true', () => {
  checkEnumValue('NOTIFI_ENVIRONMENT', NOTIFI_ENVIRONMENTS);
  checkExists('NOTIFI_POSITION_HEALTH_EVENT_TYPE_ID');
  checkDuration('NOTIFI_PUBLISH_INTERVAL_MS', 1000);
  checkExists('NOTIFI_SECRET');
  checkExists('NOTIFI_SID');
});
checkLiquidationModeConditionally(LiquidationMode.Simple, () => checkMarketIdList('OWED_PREFERENCES', 1));
checkDuration('RISK_PARAMS_POLL_INTERVAL_MS', 1000);
checkDuration('SEQUENTIAL_TRANSACTION_DELAY_MS', 10);
checkConditionally(!process.env.SUBGRAPH_URLS, () => checkExists('SUBGRAPH_URL'));

if (!Number.isNaN(Number(process.env.AUTO_DOWN_FREQUENCY_SECONDS))) {
  Logger.info(`Setting auto kill in ${process.env.AUTO_DOWN_FREQUENCY_SECONDS} seconds...`);
  setTimeout(() => {
    Logger.info('Killing bot now!');
    process.exit(0);
  }, Number(process.env.AUTO_DOWN_FREQUENCY_SECONDS) * 1000);
}

const originalWarn = console.warn;
console.warn = (msg?: any, ...args: any[]) => {
  if (
    typeof msg === 'string'
    && (msg.includes('version=providers/5.7.2') || msg.includes('version=web/5.7.1'))
  ) {
    return; // skip
  }
  originalWarn(msg, ...args); // allow others
};

const originalError = console.error;
console.error = (msg?: any, ...args: any[]) => {
  if (
    typeof msg === 'string'
    && (msg.includes('version=providers/5.7.2') || msg.includes('version=web/5.7.1'))
  ) {
    return; // skip
  }
  originalError(msg, ...args); // allow others
};

async function start() {
  const networkId = await dolomite.web3.eth.net.getId();

  const blockStore = new BlockStore();
  const marketStore = new MarketStore(blockStore);
  const accountStore = new AccountStore(blockStore, marketStore);
  const asyncActionStore = new AsyncActionStore(blockStore);
  const asyncActionRetryStore = new AsyncActionRetryStore();
  const balanceStore = new BalanceStore(marketStore);
  const liquidationStore = new LiquidationStore();
  const riskParamsStore = new RiskParamsStore(blockStore);
  const glvLiquidityStore = new GlvLiquidityStore(networkId);
  const dolomiteLiquidator = new DolomiteLiquidator(
    accountStore,
    asyncActionStore,
    asyncActionRetryStore,
    blockStore,
    marketStore,
    balanceStore,
    liquidationStore,
    riskParamsStore,
  );
  const gasPriceUpdater = new GasPriceUpdater();
  const notifiPositionHealthPublisher = new NotifiPositionHealthPublisher(accountStore, marketStore, riskParamsStore);
  const liquidationMode = getLiquidationMode();

  await loadAccounts();

  const { blockNumber: subgraphBlockNumber } = await getSubgraphBlockNumber();
  const { riskParams } = await getDolomiteRiskParams(subgraphBlockNumber);

  const libraryDolomiteMargin = dolomite.contracts.dolomiteMargin.options.address
  if (riskParams.dolomiteMargin !== libraryDolomiteMargin) {
    const message = `Invalid dolomite margin address found!\n
    { network: ${riskParams.dolomiteMargin} library: ${libraryDolomiteMargin} }`;
    Logger.error(message);
    return Promise.reject(new Error(message));
  } else if (networkId !== Number(process.env.NETWORK_ID)) {
    const message = `Invalid network ID found!\n
    { network: ${networkId} environment: ${Number(process.env.NETWORK_ID)} }`;
    Logger.error(message);
    return Promise.reject(new Error(message));
  }

  Logger.info({
    version: process.env.GIT_COMMIT_HASH,
  });

  Logger.info({
    message: 'DolomiteMargin data',
    accountWalletAddress: process.env.ACCOUNT_WALLET_ADDRESS,
    asyncActionsEnabled: process.env.ASYNC_ACTIONS_ENABLED,
    asyncActionsKeyExpirationSeconds: process.env.ASYNC_ACTIONS_KEY_EXPIRATION_SECONDS,
    dolomiteAccountNumber: process.env.DOLOMITE_ACCOUNT_NUMBER,
    dolomiteMargin: libraryDolomiteMargin,
    ethereumNodeUrl: process.env.ETHEREUM_NODE_URL,
    expirationsEnabled: process.env.EXPIRATIONS_ENABLED,
    expiredAccountDelaySeconds: process.env.EXPIRED_ACCOUNT_DELAY_SECONDS,
    expiry: dolomite.contracts.expiry.options.address,
    gasEstimationEnabled: process.env.GAS_ESTIMATION_ENABLED,
    gasPriceMultiplier: process.env.GAS_PRICE_MULTIPLIER,
    gasPriceAddition: process.env.GAS_PRICE_ADDITION_WEI,
    gasSpikeProtection: process.env.GAS_SPIKE_PROTECTION,
    glvLiquidityPollEnabled: process.env.GLV_LIQUIDITY_POLL_ENABLED,
    heapSize: `${v8.getHeapStatistics().heap_size_limit / (1024 * 1024)} MB`,
    ignoredMarkets: process.env.IGNORED_MARKETS?.split(',').map(m => parseInt(m, 10)) ?? [],
    initialGasPriceWei: process.env.INITIAL_GAS_PRICE_WEI,
    liquidationKeyExpirationSeconds: process.env.LIQUIDATION_KEY_EXPIRATION_SECONDS,
    liquidationMode,
    liquidationsEnabled: process.env.LIQUIDATIONS_ENABLED,
    minValueLiquidated: process.env.MIN_VALUE_LIQUIDATED,
    minValueLiquidatedForExternalSell: process.env.MIN_VALUE_LIQUIDATED_FOR_GENERIC_SELL,
    networkId,
    notifiEnabled: process.env.NOTIFI_ENABLED,
    notifiEnvironment: process.env.NOTIFI_ENVIRONMENT,
    notifiPositionHealthEventTypeId: process.env.NOTIFI_POSITION_HEALTH_EVENT_TYPE_ID,
    sequentialTransactionDelayMillis: process.env.SEQUENTIAL_TRANSACTION_DELAY_MS,
    subgraphUrls: SUBGRAPH_URLS,
  });

  Logger.info({
    message: 'Polling intervals',
    accountPollIntervalMillis: process.env.ACCOUNT_POLL_INTERVAL_MS,
    asyncActionPollIntervalMillis: process.env.ASYNC_ACTIONS_POLL_INTERVAL_MS,
    blockPollIntervalMillis: process.env.BLOCK_POLL_INTERVAL_MS,
    gasPricePollIntervalMillis: process.env.GAS_PRICE_POLL_INTERVAL_MS,
    glvLiquidityPollIntervalMillis: process.env.GLV_LIQUIDITY_POLL_INTERVAL_MS,
    liquidatePollIntervalMillis: process.env.LIQUIDATE_POLL_INTERVAL_MS,
    marketPollIntervalMillis: process.env.MARKET_POLL_INTERVAL_MS,
    notifiPublishIntervalMillis: process.env.NOTIFI_PUBLISH_INTERVAL_MS,
    riskParamsPollIntervalMillis: process.env.RISK_PARAMS_POLL_INTERVAL_MS,
  });

  Logger.info({
    message: 'Isolation mode assets',
    data: Object.keys(ISOLATION_MODE_CONVERSION_MARKET_ID_MAP[networkId]),
  });

  if (liquidationMode === LiquidationMode.Simple) {
    Logger.info({
      liquidationMode,
      message: 'Simple liquidation variables',
      collateralPreferences: process.env.COLLATERAL_PREFERENCES,
      liquidatorProxyV1: dolomite.liquidatorProxyV1.address,
      minAccountCollateralization: process.env.MIN_ACCOUNT_COLLATERALIZATION,
      owedPreferences: process.env.OWED_PREFERENCES,
    });
  } else if (liquidationMode === LiquidationMode.Generic) {
    const liquidatorProxyV6Address = liquidatorProxyV6.address;
    const isGlobalOperator = await dolomite.getters.getIsGlobalOperator(liquidatorProxyV6Address);
    Logger.info({
      liquidationMode,
      message: 'Generic liquidation mode variables:',
      liquidatorProxyV6: liquidatorProxyV6Address,
      liquidatorProxyV6IsGlobalOperator: isGlobalOperator,
    });
    if (!isGlobalOperator) {
      throw new Error(`Liquidator proxy v5 is not global operator: ${liquidatorProxyV6Address}`);
    }
  } else {
    throw new Error(`Invalid liquidation mode: ${liquidationMode}`);
  }

  if (process.env.LIQUIDATIONS_ENABLED === 'true') {
    await initializeDolomiteLiquidations();
  }

  // Star the block store and wait to finish the first round of polling
  blockStore.start();
  await sleep(Number(process.env.BLOCK_POLL_INTERVAL_MS));

  marketStore.start();
  balanceStore.start();
  accountStore.start();
  riskParamsStore.start();
  gasPriceUpdater.start();

  if (process.env.ASYNC_ACTIONS_ENABLED === 'true') {
    asyncActionStore.start();
  }

  if (process.env.GLV_LIQUIDITY_POLL_ENABLED === 'true') {
    glvLiquidityStore.start();
  }

  if (process.env.NOTIFI_ENABLED === 'true') {
    notifiPositionHealthPublisher.start();
  }

  if (
    process.env.LIQUIDATIONS_ENABLED === 'true'
    || process.env.EXPIRATIONS_ENABLED === 'true'
    || process.env.ASYNC_ACTIONS_ENABLED === 'true'
  ) {
    dolomiteLiquidator.start();
  }
  return true
}

start().catch(error => {
  Logger.error({
    message: `Found error while starting: ${error.toString()}`,
    error: JSON.stringify(error),
  })
  process.exit(1)
});
