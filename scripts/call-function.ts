import { getGasPriceWei, updateGasPrice } from '../src/helpers/gas-price-helpers';
import { dolomite, loadAccounts } from '../src/helpers/web3';

async function main() {
  await loadAccounts();
  await updateGasPrice(dolomite);

  await dolomite.web3.eth.sendTransaction({
    to: '',
    data: '',
    gas: 10_000_000,
    gasPrice: getGasPriceWei().times(1.1).integerValue().toFixed(),
  })
}

main().catch(error => {
  console.error(`Found error while starting: ${error.toString()}`, error);
  process.exit(1);
});
