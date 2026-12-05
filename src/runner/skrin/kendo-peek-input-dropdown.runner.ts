import Bluebird from 'bluebird';
import moment from 'moment-timezone';
import type { NikParseResult } from 'nik-parser-jurusid';
import * as nikUtils from 'nik-parser-jurusid/index';
import { array_shuffle } from 'sbg-utility';
import { loadCsvData } from '../../../data/index.js';
import type { ExcelRowData } from '../../../globals.js';
import { sleep } from '../../index-exports.js';
import getPuppeteerWithParallel from '../../puppeteer/parallel/getPuppeteerWithParallel.js';
import { waitForDomStable, peekKendoDropdown } from '../../puppeteer_utils.js';
import { autoLoginAndEnterSkriningPage } from '../../skrin_puppeteer.js';
import { fixData } from '../../xlsx-helper.js';
import { confirmIdentityModal } from './confirmIdentityModal.js';
import { fillDateEntry, FillNik, fillTempatSkrining } from './direct-helper.js';
import { isIdentityModalVisible } from './isIdentityModalVisible.js';
import { cleanNikErrorNotification } from './isNikErrorVisible.js';
import { isNIKNotFoundModalVisible } from './isNIKNotFoundModalVisible.js';

async function main() {
  const { page, release } = await getPuppeteerWithParallel();

  const dataKunto = await Bluebird.filter(await loadCsvData<ExcelRowData>(), async (data: ExcelRowData) => {
    return data.nik && data.nik.trim().length > 0 && nikUtils.isValidNIK(data.nik);
  });

  const data = array_shuffle(dataKunto).shift();
  const fixedData = await fixData(data, { autofillTanggalEntry: true, fixNamaBayi: true });
  const parsedNik: NikParseResult = fixedData.parsed_nik || (await nikUtils.nikParse(fixedData.nik));
  const parsedNikData = parsedNik.status === 'success' ? parsedNik.data : null;
  const tanggalEntry = fixedData['TANGGAL ENTRY'] || fixedData.tanggal;

  // validate tanggal entry is DD/MM/YYYY format using moment
  if (!tanggalEntry || !moment(tanggalEntry, 'DD/MM/YYYY', true).isValid()) {
    console.error('Invalid TANGGAL ENTRY format. Expected DD/MM/YYYY, got:', tanggalEntry);
    process.exit(1);
  }

  await autoLoginAndEnterSkriningPage(page);
  await fillDateEntry(page, tanggalEntry);
  await fillTempatSkrining(page);
  await FillNik(page, parsedNikData?.nik ?? fixedData.nik);

  await waitForDomStable(page, 5000, 60000);
  if (await isIdentityModalVisible(page)) {
    console.log('Identity modal detected, confirming identity...');
    await confirmIdentityModal(page);
  } else {
    console.log('No identity modal detected, proceeding...');
  }

  await sleep(2000);

  // Check if NIK not found modal visible
  const isNikNotFound = await isNIKNotFoundModalVisible(page);
  console.log('Is NIK not found modal visible:', isNikNotFound);

  await cleanNikErrorNotification(page);

  // Peek (read all options without selecting) the kelurahan Kendo dropdown
  const kelurahanOptions = await peekKendoDropdown(page, '#field_item_kelurahan_ktp_id', true);
  console.log('Kelurahan Kendo dropdown options:', kelurahanOptions);

  release();
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
