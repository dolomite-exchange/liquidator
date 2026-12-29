/** @formatter:off */
import '../src/lib/env';
/** @formatter:on */
import { BigNumber, Decimal } from '@dolomite-exchange/dolomite-margin';
import { INTEGERS } from '@dolomite-exchange/dolomite-margin/dist/src/lib/Constants';
import axios from 'axios';
import v8 from 'v8';
import { getActiveSubgraphUrl } from '../src/clients/subgraph';
import { dolomite } from '../src/helpers/web3';
import { TEN_BI } from '../src/lib/constants';
import Logger from '../src/lib/logger';

const ONE_DOLLAR = new BigNumber(10).pow(36);

async function start() {
  Logger.info({
    message: 'Get Accrued Earnings Configuration:',
    heapSize: `${v8.getHeapStatistics().heap_size_limit / (1024 * 1024)} MB`,
    subgraphUrl: getActiveSubgraphUrl(),
    subgraphBlocksUrl: process.env.SUBGRAPH_BLOCKS_URL,
  });

  const count = await dolomite.getters.getNumMarkets();
  const lastWeekNumber = await axios.get(`https://api.dolomite.io/blocks/${dolomite.networkId}/daily-block-numbers`)
    .then(blocks => parseInt(blocks.data.day_83[0].number, 10));
  const marketAndCumulativeEarningsUsd: [number, Decimal, Decimal][] = [];
  const marketAndEarningsThisWeekUsd: [number, Decimal, Decimal][] = [];
  let totalEarningsUsd = INTEGERS.ZERO;
  let earningsDeltaUsd = INTEGERS.ZERO;
  for (let i = 0; i < count.toNumber(); i += 1) {
    try {
      const marketId = new BigNumber(i);
      const decimals = await dolomite.token.getDecimals(
        await dolomite.getters.getMarketTokenAddress(marketId),
      );
      const cumulativeEarnings = await dolomite.getters.getNumExcessTokens(marketId);
      const earningsLastWeek = await dolomite.getters.getNumExcessTokens(marketId, { blockNumber: lastWeekNumber });
      const price = await dolomite.getters.getMarketPrice(marketId);
      const cumulativeEarningsUsd = cumulativeEarnings.times(price).div(ONE_DOLLAR);
      const cumulativeEarningsLastWeekUsd = earningsLastWeek.times(price).div(ONE_DOLLAR);
      marketAndCumulativeEarningsUsd.push([
        marketId.toNumber(),
        cumulativeEarnings.div(TEN_BI.pow(decimals)),
        cumulativeEarningsUsd,
      ]);
      totalEarningsUsd = totalEarningsUsd.plus(cumulativeEarningsUsd);

      const earningsThisWeekWeek = cumulativeEarnings.minus(earningsLastWeek);
      const earningsThisWeekUsd = cumulativeEarningsUsd.minus(cumulativeEarningsLastWeekUsd);
      earningsDeltaUsd = earningsDeltaUsd.plus(earningsThisWeekUsd);
      marketAndEarningsThisWeekUsd.push([
        marketId.toNumber(),
        earningsThisWeekWeek.div(TEN_BI.pow(decimals)),
        earningsThisWeekUsd,
      ]);
    } catch (e: any) {
      if (!e.message.toLowerCase().includes('price is expired')) {
        console.warn(`Could not earnings data for market ${i} due to error`, e);
      }
    }
  }

  const topMarketsFormatted = marketAndCumulativeEarningsUsd
    .sort((a, b) => b[2].minus(a[2]).toNumber())
    .map(([market, units, earnings]) => `${market}: $${earnings.toFormat(2)} (${units.toFormat(6)} units)`)
    .slice(0, Math.min(10, count.toNumber()));

  const topMarketsDeltaFormatted = marketAndEarningsThisWeekUsd
    .sort((a, b) => b[2].minus(a[2]).toNumber())
    .map(([market, units, earnings]) => `${market}: $${earnings.toFormat(2)} (${units.toFormat(6)} units)`)
    .slice(0, Math.min(10, count.toNumber()));

  console.log('----------------------------------------------------')
  console.log('------------------- Earnings Data ------------------');
  console.log('----------------------------------------------------')
  console.log('Cumulative Earnings:', `$${totalEarningsUsd.toFormat(2)}`);
  console.log('Top 10 markets:', JSON.stringify(topMarketsFormatted, null, 2));
  console.log('----------------------------------------------------')
  console.log('----------------------------------------------------')
  console.log('Earnings Delta:', `$${earningsDeltaUsd.toFormat(2)}`);
  console.log('Top 10 markets (delta):', `$${JSON.stringify(topMarketsDeltaFormatted, null, 2)}`);
  console.log('----------------------------------------------------')

  return true
}

start().catch(error => {
  Logger.error({
    message: `Found error while starting: ${error.toString()}`,
    error,
  })
  process.exit(1)
});
