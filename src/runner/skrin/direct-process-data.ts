import moment from 'moment';
import type { NikParseResult } from 'nik-parser-jurusid';
import * as nikUtils from 'nik-parser-jurusid/index';
import path from 'path';
import type { Browser, Page } from 'puppeteer';
import { isEmpty, writefile } from 'sbg-utility';
import type { ExcelRowData, fixDataResult } from '../../../globals.js';
import { findExactKelurahanFromAddress } from '../../address/index.js';
import type { LogDatabase } from '../../database/LogDatabase.js';
import { MysqlLogDatabase } from '../../database/MysqlLogDatabase.js';
import { SQLiteLogDatabase } from '../../database/SQLiteLogDatabase.js';
import { isElementExist, isElementVisible, typeAndTrigger, waitForDomStable } from '../../puppeteer_utils.js';
import { autoLoginAndEnterSkriningPage } from '../../skrin_puppeteer.js';
import FileLockHelper from '../../utils/FileLockHelper.js';
import { extractNumericWithComma, getNumbersOnly, sleep, waitEnter } from '../../utils/index.js';
import { findInArray, ucwords } from '../../utils/string.js';
import { fixData } from '../../xlsx-helper.js';
import { confirmIdentityModal } from './confirmIdentityModal.js';
import { selectDateWithUI, setDatepickerValue } from './datePicker.js';
import { getNormalizedFormValues } from './getNormalizedFormValues.js';
import { getPersonInfo } from './getPersonInfo.js';
import { isIdentityModalVisible } from './isIdentityModalVisible.js';
import { isInvalidAlertVisible } from './isInvalidAlertVisible.js';
import { isNikErrorVisible } from './isNikErrorVisible.js';
import { isNIKNotFoundModalVisible } from './isNIKNotFoundModalVisible.js';
import { isSaveConfirmationModalVisible } from './isSaveConfirmationModalVisible.js';
import { isSessionExpiredAlertVisible } from './isSessionExpiredAlertVisible.js';
import { isSubmitModalConfirmationVisible } from './isSubmitModalConfirmationVisible.js';
import { isSuccessNotificationVisible } from './isSuccessNotificationVisible.js';
import removeDuplicateKeys from '../../utils/removeDuplicateKeys.cjs';
import isValidName from './isValidName.cjs';

export type ProcessDataResult =
  | { status: 'success'; data: fixDataResult }
  | { status: 'error'; reason?: 'invalid_nik_length' | 'data_not_found' | string; description?: string };

type NormalizedFormValue = Awaited<ReturnType<typeof getNormalizedFormValues>>[number];

/**
 * Waits up to 5 minutes for the success notification to appear.
 * Returns true if visible within the timeout, false otherwise.
 */
async function waitForSuccessNotification(page: Page): Promise<boolean> {
  const waitStart = Date.now();
  while (true) {
    if (await isSuccessNotificationVisible(page)) {
      console.log('✅ Success notification is visible');
      return true;
    }
    const elapsedSeconds = Math.floor((Date.now() - waitStart) / 1000);
    if (elapsedSeconds >= 300) {
      process.stdout.write('\n');
      process.stderr.write(`❌ Timed out waiting for success notification after ${elapsedSeconds} seconds.\n`);
      return false;
    }
    await new Promise((r) => setTimeout(r, 1000));
    process.stdout.write(`\rWaiting for success notification modal to be visible... ${elapsedSeconds}s elapsed`);
  }
}

/**
 * Resolves a patient's address via geocoding (with parsed-NIK fallback), validates all
 * required components, then types them into the KTP address fields on the form.
 *
 * Mutates `fixedData._address` with the raw geocoder result when available.
 *
 * @param page Puppeteer page instance.
 * @param fixedData The fixed/normalized row data (mutated to store `_address`).
 * @param parsedNik Parsed NIK result used as fallback when geocoding is incomplete.
 * @throws If address components cannot be resolved or required fields remain empty.
 */
async function resolveAndFillAddress(
  page: Page,
  fixedData: Awaited<ReturnType<typeof fixData>>,
  parsedNik: NikParseResult
): Promise<void> {
  if (!fixedData.alamat || fixedData.alamat.length === 0) {
    throw new Error("❌ Failed to take the patient's address");
  }

  let provinsi = '',
    kabupatenOrKota = '',
    kecamatan = '',
    kelurahan = '';

  const parsedNikData = parsedNik?.status === 'success' ? parsedNik.data : null;
  if (!parsedNikData) {
    throw new Error(
      `❌ Failed to determine address: parsed NIK data is not available ` +
        `(nik=${fixedData.nik || '<unknown>'}, alamat=${fixedData.alamat || '<unknown>'})`
    );
  }

  console.log(`Resolving exact kelurahan for address: ${fixedData.alamat}`);
  const resolvedAddress = await findExactKelurahanFromAddress(parsedNikData, fixedData.alamat);

  if (!resolvedAddress) {
    throw new Error(
      `❌ Failed to determine address: resolver returned no result ` +
        `(nik=${fixedData.nik || '<unknown>'}, alamat=${fixedData.alamat || '<unknown>'})`
    );
  }

  if (resolvedAddress.geocoded) {
    fixedData._address = resolvedAddress.geocoded.raw || resolvedAddress.geocoded;
    console.log('Geocoder result:', resolvedAddress.geocoded);
  }

  console.log('Exact kelurahan resolver result:', {
    source: resolvedAddress.source,
    name: resolvedAddress.name,
    id: resolvedAddress.id
  });

  provinsi = resolvedAddress.result?.provinsi || parsedNikData.provinsi || '';
  kabupatenOrKota = resolvedAddress.result?.kotakab || parsedNikData.kotakab || '';
  kecamatan = resolvedAddress.result?.kecamatan || (parsedNikData as any).kecamatan || parsedNikData.namaKec || '';
  kelurahan = resolvedAddress.result?.kelurahan || resolvedAddress.name || '';

  if (isEmpty(kelurahan)) {
    throw new Error(
      `❌ Failed to determine kelurahan: resolver returned no kelurahan ` +
        `(nik=${fixedData.nik || '<unknown>'}, alamat=${fixedData.alamat || '<unknown>'})`
    );
  }

  if (typeof kelurahan !== 'string' || isEmpty(kelurahan)) {
    console.log({ provinsi, kotakab: kabupatenOrKota, kecamatan, kelurahan });
    throw new Error('kelurahan should be string');
  }

  if (isEmpty(provinsi) || isEmpty(kabupatenOrKota) || isEmpty(kecamatan) || isEmpty(kelurahan)) {
    throw new Error(
      `Missing required address fields: provinsi='${provinsi}', kotakab='${kabupatenOrKota}', ` +
        `kecamatan='${kecamatan}', kelurahan='${kelurahan}'`
    );
  }

  console.log(`Inputting address ${provinsi} -> ${kabupatenOrKota} -> ${kecamatan} -> ${kelurahan}`);

  for (const [containerSelector, value] of [
    ['#field_item_provinsi_ktp_id input[type="text"]', ucwords(provinsi)],
    ['#field_item_kabupaten_ktp_id input[type="text"]', ucwords(kabupatenOrKota)],
    ['#field_item_kecamatan_ktp_id input[type="text"]', ucwords(kecamatan)],
    ['#field_item_kelurahan_ktp_id input[type="text"]', ucwords(kelurahan)],
    ['#field_item_alamat_ktp textarea', fixedData.alamat]
  ] as const) {
    if (containerSelector.endsWith('textarea')) {
      await page.waitForSelector(containerSelector, { visible: true });
      // Clear textarea first to prevent duplicate addresses
      await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (el) (el as HTMLTextAreaElement).value = '';
      }, containerSelector);
      await page.type(containerSelector, value, { delay: 100 });
    } else {
      await typeAndTrigger(page, containerSelector, value);
    }
    await sleep(200);
  }

  const invalidAlert = await isInvalidAlertVisible(page);
  if (invalidAlert.result) {
    const findAddressError = findInArray(invalidAlert.contents, /kabupaten/i);
    if (findAddressError.length > 0) {
      console.log({ provinsi, kotakab: kabupatenOrKota, kecamatan, kelurahan });
      throw new Error(`Address validation error: ${findAddressError.join('; ')}`);
    }
  }
}

/**
 * Fills province and city fields with default Surabaya values if they are empty on the form.
 * Called after identity confirmation to guard against blank location data.
 *
 * @param page Puppeteer page instance.
 * @param province Current province value read from the page.
 * @param city Current city value read from the page.
 */
async function fillFallbackLocationIfEmpty(page: Page, province: string, city: string): Promise<void> {
  console.log(`Provinsi: ${province}`, province.length === 0 ? '(empty)' : '');
  if (province.length === 0) {
    await typeAndTrigger(page, '#field_item_provinsi_ktp_id input[type="text"]', 'Jawa Timur');
  }

  console.log(`Kabupaten/Kota: ${city}`, city.length === 0 ? '(empty)' : '');
  if (city.length === 0) {
    await typeAndTrigger(page, '#field_item_kabupaten_ktp_id input[type="text"]', 'Kota Surabaya');
  }
}

/**
 * Fills all "Tidak" (No) fields in the skrining form, including gender-specific,
 * age-specific (balita), diabetes, batuk, and CXR fields.
 *
 * @param page Puppeteer page instance.
 * @param ctx Context derived from the patient record and page state.
 */
async function fillAllTidakFields(
  page: Page,
  ctx: { gender: string; age: number; hasDiabetes: boolean; hasBatuk: boolean }
): Promise<void> {
  // Always-Tidak fields - use typeAndTrigger with direct input[type="text"] selectors
  const alwaysTidakSelectors = [
    '#field_item_riwayat_kontak_tb_id input[type="text"]',
    '#field_item_risiko_1_id input[type="text"]',
    '#field_item_risiko_4_id input[type="text"]',
    '#field_item_risiko_5_id input[type="text"]',
    '#field_item_risiko_7_id input[type="text"]',
    '#field_item_risiko_10_id input[type="text"]',
    '#field_item_risiko_11_id input[type="text"]',
    '#field_item_gejala_2_3_id input[type="text"]',
    '#field_item_gejala_2_4_id input[type="text"]',
    '#field_item_gejala_2_5_id input[type="text"]',
    '#field_item_gejala_6_id input[type="text"]'
  ];

  // Gender-specific: risiko kehamilan only applies to perempuan
  if (ctx.gender.toLowerCase().trim() === 'perempuan') {
    alwaysTidakSelectors.push('#field_item_risiko_9_id input[type="text"]');
  }

  for (const selector of alwaysTidakSelectors) {
    console.log(`Filling ${selector} with "Tidak"`);
    await typeAndTrigger(page, selector, 'Tidak', { skip: true });
  }

  // Diabetes: Ya or Tidak
  console.log(`Filling diabetes field with "${ctx.hasDiabetes ? 'Ya' : 'Tidak'}"`);
  await typeAndTrigger(page, '#field_item_risiko_6_id input[type="text"]', ctx.hasDiabetes ? 'Ya' : 'Tidak');

  // Age-specific: gejala balita fields are conditionally rendered
  if (ctx.age < 18) {
    console.log('Filling balita-specific fields with "Tidak" since age is under 18');
    const gejalaBalitaSelectors = [
      '#field_item_gejala_1_1_id input[type="text"]',
      '#field_item_gejala_1_3_id input[type="text"]',
      '#form_item_gejala_1_4_id input[type="text"]',
      '#field_item_gejala_1_5_id input[type="text"]'
    ];

    for (const selector of gejalaBalitaSelectors) {
      if (await isElementExist(page, selector)) {
        const visible = await isElementVisible(page, selector);
        console.log(`${selector} is visible: ${visible}`);
        if (visible) {
          console.log(`Filling ${selector} with "Tidak"`);
          await typeAndTrigger(page, selector, 'Tidak');
          await sleep(200);
        }
      }
    }
  }

  await page.keyboard.press('Tab');

  // Batuk: Tidak if no cough, otherwise handled by caller via keterangan
  if (!ctx.hasBatuk) {
    console.log('Filling batuk field with "Tidak" since no cough is present');
    await typeAndTrigger(page, '#field_item_gejala_2_1_id input[type="text"]', 'Tidak');
  }

  // CXR: always Tidak
  console.log('Filling CXR fields with "Tidak"');
  await typeAndTrigger(page, '#form_item_cxr_pemeriksaan_id input', 'Tidak');
  await typeAndTrigger(page, '#form_item_cxr_alasan textarea', 'Tidak tahu');
}

/**
 * Processes a single row of Excel data by automating the form-filling process on the skrining site.
 *
 * Steps include navigating pages, inputting data, checking for modals and alerts,
 * correcting job/location fields, and submitting the form.
 *
 * @async
 * @param page Puppeteer `Page` or `Browser`. If a `Browser` is provided, the first available page is used or a new page is created.
 * @param data Single row of Excel data to submit.
 * @param database Database instance used for reading and writing logs.
 * @param options Optional settings that modify validation behavior — `skipValidateDb` (default false), `skipCurrentMonthValidation`, `skipCurrentYearValidation`.
 * @returns Result of processing: on success returns status 'success' with processed data; on error returns status 'error' with reason and description.
 * @throws If required fields are missing or an unexpected state is encountered.
 */
export async function processData(
  page: Page | Browser | null | undefined,
  data: ExcelRowData,
  database: LogDatabase | MysqlLogDatabase | SQLiteLogDatabase,
  options: { skipValidateDb?: boolean; skipCurrentMonthValidation?: boolean; skipCurrentYearValidation?: boolean } = {
    skipValidateDb: false
  }
): Promise<ProcessDataResult> {
  if (!page) {
    throw new Error('Puppeteer page instance is required');
  }
  if ('pages' in page) {
    const pages = await page.pages();
    page = pages[0] || (await page.newPage());
  }
  page.setDefaultTimeout(0);
  page.setDefaultNavigationTimeout(0);

  // Note: keep login early to ensure session available for locking checks/UI interactions.
  await autoLoginAndEnterSkriningPage(page);
  await waitForDomStable(page, 3000, 60000);
  await page.waitForSelector('#nik', { visible: true });

  if (!data) {
    throw new Error('No more data to process.');
  }

  const NIK = data.nik;
  if (!nikUtils.isValidNIK(NIK)) {
    console.log(`📝 [DB] Writing invalid NIK log for NIK: ${NIK}`);
    await database.addLog({
      id: String(NIK),
      data: { ...data, status: 'invalid' },
      message: 'Invalid NIK format'
    });
    console.log(`✅ [DB] Invalid NIK log written for NIK: ${NIK}`);
    console.error(`Skipping due to invalid NIK format: ${NIK}`);
    return {
      status: 'error',
      reason: 'invalid_nik_format',
      description: `Skipping due to invalid NIK format: ${NIK}`
    };
  }

  if (!options?.skipValidateDb) {
    const existing = await database.getLogById(getNumbersOnly(NIK));
    if (existing && existing.data) {
      console.log(`Data with NIK ${NIK} has already been processed. Skipping...`);
      return {
        status: 'error',
        reason: 'duplicate_entry',
        description: `Data with NIK ${NIK} has already been processed.`
      };
    }
  }

  // Fix and normalize data before processing
  const fixedData = await fixData(data, { autofillTanggalEntry: true, fixNamaBayi: true });
  const parsedNik: NikParseResult = fixedData.parsed_nik || (await nikUtils.nikParse(fixedData.nik));

  // Acquire an exclusive lock for this NIK+NAMA to prevent concurrent processing.
  const rawName = (fixedData.nama || fixedData.NAMA || data.nama || '').toString();
  const sanitizeName = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 60);
  const lockFileName = `${getNumbersOnly(NIK)}_${sanitizeName(rawName)}.lock`;
  const lockFilePath = path.join(process.cwd(), 'tmp', 'locks', lockFileName);
  const locker = new FileLockHelper(lockFilePath);
  if (!locker.lock()) {
    console.warn(`Skipping NIK ${NIK} — locked by another process (lock=${lockFilePath})`);
    return {
      status: 'error',
      reason: 'in_progress',
      description: `Another process is handling this NIK/NAMA (lock=${lockFilePath})`
    };
  }

  try {
    console.log('Processing:', removeDuplicateKeys(fixedData));

    const tanggalEntry = fixedData['TANGGAL ENTRY'] || fixedData.tanggal;

    // Always validate the date format to ensure it's in DD/MM/YYYY format, which is required by the form.
    if (!`${tanggalEntry}`.includes('/') || !tanggalEntry || tanggalEntry.length < 8) {
      throw new Error(
        `INVALID DATE: tanggal=${String(tanggalEntry)} (type=${typeof tanggalEntry}) - data=${JSON.stringify(
          fixedData,
          null,
          2
        )}`
      );
    }

    const parseTanggal = moment(tanggalEntry, 'DD/MM/YYYY', true); // strict parsing

    // Always validate the parsed date to ensure it's a valid calendar date.
    if (!parseTanggal.isValid()) {
      throw new Error(
        `INVALID DATE (parse failed): tanggal=${String(tanggalEntry)} (type=${typeof tanggalEntry}) - data=${JSON.stringify(
          fixedData,
          null,
          2
        )}`
      );
    }

    // Disallow Sunday dates as the system does not accept them.
    if (parseTanggal.day() === 0) {
      throw new Error(`SUNDAY DATE NOT ALLOWED: ${tanggalEntry}`);
    }

    const today = moment();

    if (options?.skipCurrentYearValidation) {
      console.warn('skipCurrentYearValidation enabled — skipping current year validation for', tanggalEntry);
    } else if (parseTanggal.year() !== today.year()) {
      throw new Error(
        `YEAR NOT ALLOWED: tanggal=${String(tanggalEntry)} (type=${typeof tanggalEntry}) - data=${JSON.stringify(
          fixedData,
          null,
          2
        )}`
      );
    }

    if (options?.skipCurrentMonthValidation) {
      console.warn('skipCurrentMonthValidation enabled — skipping current month validation for', tanggalEntry);
    } else if (parseTanggal.month() !== today.month()) {
      const logFile = path.join(process.cwd(), `tmp/logs/invalid_month_entries/${fixedData.nik}.log`);
      const logContent = `Invalid month entry: ${tanggalEntry}\nType tanggalEntry=${typeof tanggalEntry}\nData: ${JSON.stringify(fixedData, null, 2)}\n\n`;
      writefile(logFile, logContent);
      throw new Error(
        `MONTH NOT ALLOWED: tanggal=${String(tanggalEntry)} (type=${typeof tanggalEntry}) logged to ${logFile}`
      );
    }

    try {
      await setDatepickerValue(page, tanggalEntry);
      await selectDateWithUI(page, tanggalEntry, { skipMonthNavigation: true });
    } catch (error) {
      const description = error instanceof Error ? error.message : String(error);
      console.error('Failed to set or select tanggal entry date:', description);
      return {
        status: 'error',
        reason: 'datepicker_error',
        description: `Failed to set or select tanggal entry date: ${description}`
      };
    }

    // Wait for nik field to be ready after date selection
    await page.waitForSelector('#nik', { visible: true });
    await sleep(1000);

    await typeAndTrigger(page, 'input[name="tempat_skrining_id_input"]', 'Puskesmas');

    // Type NIK with retry logic
    const nikToEnter = getNumbersOnly(NIK);
    for (let attempt = 1; attempt <= 3; attempt++) {
      await typeAndTrigger(page, '#nik', nikToEnter);
      const nikValue = await page.$eval('#nik', (el) => (el as HTMLInputElement).value);
      if (nikValue && nikValue.trim() !== '') {
        console.log(`✅ NIK set successfully on attempt ${attempt}: ${nikValue}`);
        break;
      }
      console.log(`⚠️ NIK field empty on attempt ${attempt}, retrying...`);
      await sleep(500);
    }

    await waitForDomStable(page, 5000, 60000);

    // Check if the ID modal appears
    try {
      await page.waitForSelector('.k-widget.k-window.k-window-maximized', { timeout: 5000 });
    } catch (_e) {
      //
    }

    try {
      await page.waitForSelector('[aria-labelledby="dialogconfirm_wnd_title"]', { visible: true, timeout: 5000 });
    } catch (_e) {
      //
    }

    if (await isIdentityModalVisible(page)) {
      console.log('Identity modal detected, confirming identity...');
      await confirmIdentityModal(page);
    }

    // Check if NIK not found modal visible
    const isNikNotFound = await isNIKNotFoundModalVisible(page);
    console.log('Is NIK not found modal visible:', isNikNotFound);

    /**
     * input required fields: nama, gender, tgl_lahir, alamat, provinsi, kabupaten/kota, kecamatan, kelurahan
     */
    const inputRequiredFields = async function ({
      nama,
      gender,
      tgl_lahir,
      fixedData,
      parsedNik
    }: {
      nama: string;
      gender: string;
      tgl_lahir: string;
      fixedData: Awaited<ReturnType<typeof fixData>>;
      parsedNik: NikParseResult;
    }) {
      if (!nama || nama.length === 0) {
        throw new Error("❌ Failed to take the patient's name");
      }
      // Map gender initial to full text for dropdown
      const genderFull = gender === 'L' ? 'Laki-laki' : gender === 'P' ? 'Perempuan' : gender;
      await typeAndTrigger(page, '#field_item_nama_peserta input[name="nama_peserta"]', nama);
      await typeAndTrigger(page, '#field_item_jenis_kelamin_id input[type="text"]', genderFull);
      await typeAndTrigger(page, '#field_item_tgl_lahir input[type="text"]', tgl_lahir);
      await typeAndTrigger(page, 'input[name="pekerjaan_id_input"]', fixedData.pekerjaan);
      await resolveAndFillAddress(page, fixedData, parsedNik);
    };

    if (isNikNotFound) {
      const shouldClickYes = await page.evaluate(() => {
        const dialog = document.querySelector('#dialogconfirm') as HTMLElement | null;
        if (!dialog) return false;

        const text = (dialog.innerText || dialog.textContent || '').toLowerCase().replace(/\s+/g, ' ').trim();
        const clickYesTriggers = [
          'access to resources is temporary closed',
          'the daily quota has reached the maximum limit',
          'data tidak ditemukan'
        ];

        return clickYesTriggers.some((trigger) => text.includes(trigger));
      });

      console.log('Should click Yes on NIK not found modal:', shouldClickYes);

      if (shouldClickYes) {
        // Wait for modal title to be visible for robust detection
        await page.waitForSelector('#dialogconfirm_wnd_title', { visible: true, timeout: 10000 });
        await sleep(500);

        // Verify it's the "Data tidak ditemukan" manual input modal (not submit confirmation)
        // This modal has text "Apakah Anda akan melanjutkan penginputan manual?"
        const isManualInputModal = await page.evaluate(() => {
          const modal = document.querySelector('#dialogconfirm') as HTMLElement | null;
          if (!modal) return false;
          const text = modal.innerText || modal.textContent || '';
          return (
            text.includes('Apakah Anda akan melanjutkan penginputan manual') || text.includes('Data tidak ditemukan')
          );
        });

        if (!isManualInputModal) {
          throw new Error('❌ Expected manual input modal, but different modal found');
        }

        // Click "Ya" button for "Data tidak ditemukan" manual input modal
        const yesButton = await page.waitForSelector('#dialogconfirm #yesButton', { visible: true, timeout: 5000 });
        await yesButton.click();

        // Wait for modal to close
        await page.waitForSelector('#dialogconfirm_wnd_title', { hidden: true, timeout: 5000 }).catch(() => {});
        await sleep(1000);

        const NAMA = fixedData.nama || fixedData.NAMA || '';

        if (!fixedData.genderInitial) {
          throw new Error("❌ Failed to determine patient's gender from NIK");
        }

        const parsedLahir = moment(fixedData.tgl_lahir, ['DD/MM/YYYY', 'YYYY-MM-DD'], true);
        if (!parsedLahir.isValid()) {
          throw new Error(`❌ Invalid birth date format from NIK, expected DD/MM/YYYY, got: ${fixedData.tgl_lahir}`);
        }

        await inputRequiredFields({
          tgl_lahir: parsedLahir.format('DD/MM/YYYY'),
          nama: NAMA,
          gender: fixedData.genderInitial,
          fixedData,
          parsedNik
        });
      } else {
        return {
          status: 'error',
          reason: 'data_not_found',
          description: 'Skipping due data not found'
        };
      }
    }

    const validateAfterNikNotFound = async function (fixedData: Awaited<ReturnType<typeof fixData>>) {
      // Get the patient's name from the form after confirming identity (or if no modal appeared)
      let nama = await page.evaluate(
        () => (document.querySelector('input[name="nama_peserta"]') as HTMLInputElement)?.value
      );
      fixedData.nama_from_page = `${nama}`.trim();
      if (!isValidName(`${fixedData.nama_from_page}`, true)) {
        const NAMA = fixedData.nama || fixedData.NAMA || '';
        if (!NAMA || NAMA.length === 0) {
          console.error("❌ Failed to take the patient's name");
          return false;
        }
        nama = await page.evaluate(
          () => (document.querySelector('input[name="nama_peserta"]') as HTMLInputElement)?.value
        );
        fixedData.nama_from_page = `${nama}`.trim();
        await typeAndTrigger(page, '#field_item_nama_peserta input[name="nama_peserta"]', NAMA);
      }
      // 2nd check after typing the name if it was empty
      if (!isValidName(`${fixedData.nama_from_page}`, true)) {
        console.error("❌ Patient's name is still empty after confirmation and typing");
        return false;
      }

      // Validate jenis_kelamin (gender) is not empty
      let jenisKelamin = await page.evaluate(
        () => (document.querySelector('input[name="jenis_kelamin_id_input"]') as HTMLInputElement)?.value
      );
      fixedData.jenis_kelamin_from_page = `${jenisKelamin}`.trim();
      if (!fixedData.jenis_kelamin_from_page) {
        console.warn('Jenis Kelamin is empty, attempting to fill from fixedData...');
        if (!fixedData.genderInitial) {
          console.error("❌ Failed to determine patient's gender from NIK");
          return false;
        }
        // Map gender initial to full text for dropdown
        const genderFull =
          fixedData.genderInitial === 'L'
            ? 'Laki-laki'
            : fixedData.genderInitial === 'P'
              ? 'Perempuan'
              : fixedData.genderInitial;
        await typeAndTrigger(page, '#field_item_jenis_kelamin_id input[type="text"]', genderFull);
        await sleep(300);
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
        await sleep(200);
        jenisKelamin = await page.evaluate(
          () => (document.querySelector('input[name="jenis_kelamin_id_input"]') as HTMLInputElement)?.value
        );
        fixedData.jenis_kelamin_from_page = `${jenisKelamin}`.trim();
      }
      // Validate gender was successfully filled
      if (!fixedData.jenis_kelamin_from_page) {
        console.error("❌ Patient's gender is still empty after validation");
        return false;
      }
      return true;
    };

    // 1st attemp manual input required fields if identity modal was visible and displayed invalid data
    if ((await validateAfterNikNotFound(fixedData)) === false) {
      await inputRequiredFields({
        tgl_lahir: fixedData.tgl_lahir || '',
        nama: fixedData.nama || fixedData.NAMA || '',
        gender: fixedData.genderInitial || '',
        fixedData,
        parsedNik
      });
    }

    // 2nd attempt to validate after manual input
    if ((await validateAfterNikNotFound(fixedData)) === false) {
      throw new Error('❌ Failed to validate required fields after manual input');
    }

    // data tidak ditemukan modal may appear if NIK is not found, or if the daily quota is reached.
    if (await isNikErrorVisible(page)) {
      // Check if NIK value is already settled in the input field
      const nikValue = await page.$eval('#nik', (el) => (el as HTMLInputElement).value);
      const isNikSettled = nikValue && nikValue.trim().length === 16;

      if (isNikSettled) {
        console.log('✅ NIK value is settled (16 digits), attempting to close error notification automatically...');
        // Click the error icon image in the notification to dismiss
        try {
          const errorIcon = await page.waitForSelector('.k-notification-error .wrong-pass img', {
            visible: true,
            timeout: 2000
          });
          if (errorIcon) {
            await errorIcon.click();
            await sleep(500);
          }
        } catch (_e) {
          // Error icon not found or not clickable, continue anyway since NIK is settled
          console.log('Error icon not found or not clickable, continuing...');
        }
        // Verify notification is gone
        const stillVisible = await isNikErrorVisible(page);
        if (!stillVisible) {
          console.log('✅ Error notification dismissed, continuing...');
        } else {
          console.warn('⚠️ Error notification still visible after click, but NIK is settled. Continuing anyway...');
        }
      } else {
        console.error(
          '❌ NIK error notification is visible on the page. Please check the notification and resolve the issue.'
        );
        await waitEnter('Please check NIK error notification. Press Enter to continue...');
        throw new Error('NIK error notification visible, please re-check. Aborting...');
      }
    }

    const { gender, age, birthDate, location } = await getPersonInfo(page);
    const { province, city } = location;
    fixedData.gender_from_page = gender;
    fixedData.tgl_lahir_from_page = birthDate;
    fixedData.umur_from_page = age;
    console.log('Jenis kelamin:', gender, 'Umur:', age, 'tahun');
    if (!gender || !Number.isFinite(age)) {
      throw new Error('Invalid input: Gender or age is missing/invalid.');
    }

    await fillFallbackLocationIfEmpty(page, province, city);

    fixedData.pekerjaan_original = data.pekerjaan || '<empty>';
    console.log(`Pekerjaan: ${fixedData.pekerjaan}`);
    await typeAndTrigger(page, 'input[name="pekerjaan_id_input"]', fixedData.pekerjaan);

    const bb = fixedData.bb || fixedData.BB || null;
    const tb = fixedData.tb || fixedData.TB || null;
    console.log(`Inputting berat badan (${bb}) dan tinggi badan (${tb}) untuk NIK: ${NIK}`);

    await page.focus('#field_item_berat_badan input[type="text"]');
    await page.type('#field_item_berat_badan input[type="text"]', extractNumericWithComma(bb), { delay: 100 });
    await page.focus('#field_item_tinggi_badan input[type="text"]');
    await page.type('#field_item_tinggi_badan input[type="text"]', extractNumericWithComma(tb), { delay: 100 });

    await fillAllTidakFields(page, { gender, age, hasDiabetes: !!fixedData.diabetes, hasBatuk: !!fixedData.batuk });

    // Batuk keterangan: only needed when batuk is present (hasBatuk=false is already handled inside fillAllTidakFields)
    if (fixedData.batuk) {
      const keteranganBatuk = fixedData.batuk.replace(/ya,/, 'batuk');
      if (/\d/m.test(keteranganBatuk)) {
        await typeAndTrigger(page, '#field_item_keterangan textarea', keteranganBatuk);
        await waitEnter('Please fix data batuk/demam. Press Enter to continue...');
      } else {
        await typeAndTrigger(page, '#field_item_keterangan textarea', '');
      }
    }

    await sleep(2000);

    // Re-check if the identity modal is visible
    while (await isIdentityModalVisible(page)) {
      await confirmIdentityModal(page);
      await sleep(1000);
      if (await isIdentityModalVisible(page)) {
        await waitEnter('Please check identity modal. Press Enter to continue...');
      }
    }

    // Resolve invalid alert — retry common fixes then wait for manual intervention
    let invalidAlert = await isInvalidAlertVisible(page);
    while (invalidAlert.result) {
      await typeAndTrigger(page, 'input[name="tempat_skrining_id_input"]', 'Puskesmas');
      await typeAndTrigger(page, 'input[name="pekerjaan_id_input"]', fixedData.pekerjaan);
      invalidAlert = await isInvalidAlertVisible(page);
      if (invalidAlert.result) {
        console.dir(fixedData, { depth: null });
        console.warn('⚠️ Invalid alert detected for the following data:');
        console.warn(`  ${invalidAlert.contents.join(' - ')}`);
        await waitEnter('Please review the alert and press Enter to continue...');
      }
    }

    // Pre-submission eligibility check
    const identityModalVisible = await isIdentityModalVisible(page);
    const invalidAlertState = await isInvalidAlertVisible(page);
    const invalidAlertVisible = invalidAlertState.result;
    const nikErrorVisible = await isNikErrorVisible(page);
    const nikNotFoundModalVisible = await isNIKNotFoundModalVisible(page);
    const sessionExpiredAlertVisible = await isSessionExpiredAlertVisible(page);
    const isAllowedToSubmit =
      !identityModalVisible &&
      !invalidAlertVisible &&
      !nikErrorVisible &&
      !nikNotFoundModalVisible &&
      !sessionExpiredAlertVisible;
    console.log(
      `Submission eligibility check: identityModalVisible=${identityModalVisible}, invalidAlertVisible=${invalidAlertVisible}, nikErrorVisible=${nikErrorVisible}, nikNotFoundModalVisible=${nikNotFoundModalVisible}, sessionExpiredAlertVisible=${sessionExpiredAlertVisible}, isAllowedToSubmit=${isAllowedToSubmit}`
    );
    if (invalidAlertState.contents.length > 0) {
      console.log(`Invalid alert contents: ${invalidAlertState.contents.join(' | ')}`);
    }

    if (sessionExpiredAlertVisible) {
      console.warn('⚠️ Session expired alert detected. Attempting to re-login...');
      await waitEnter('Session expired. Please log in again, then press Enter to continue...');
      await autoLoginAndEnterSkriningPage(page);
      return {
        status: 'error',
        reason: 'session_expired',
        description:
          'Session expired during processing. Please re-run the process for this entry after logging in again.'
      };
    }

    if (isAllowedToSubmit) {
      console.log(`Getting form values for NIK: ${NIK} before submission...`);
      const formValues: NormalizedFormValue[] = await getNormalizedFormValues(page);
      fixedData.formValues = formValues;
      console.log(`Form values for NIK: ${NIK} (${formValues.length} items)`);
      for (const [index, formValue] of formValues.entries()) {
        console.log(`Form value #${index + 1} for NIK ${NIK}:`, formValue);
      }

      console.log('Clicking the save button...');
      await page.$eval('#save', (el) => el.scrollIntoView());
      await page.evaluate(() => {
        const el = document.querySelector('#save');
        if (el) {
          el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        }
      });

      // Check for validation errors (Kendo UI validation tooltips) before waiting for modal
      // If required fields are not filled, validation tooltips appear instead of the confirmation modal
      await sleep(500); // Brief wait for validation to appear
      const invalidAlertState = await isInvalidAlertVisible(page);
      if (invalidAlertState.result) {
        console.log(`⚠️ Validation errors detected after save click: ${invalidAlertState.contents.join(' | ')}`);

        // Check for domicile address validation errors and auto-fill if found
        const domicileErrors = invalidAlertState.contents.filter(
          (msg) =>
            msg.includes('Kabupaten/Kota Domisili') ||
            msg.includes('Provinsi Domisili') ||
            msg.includes('Kecamatan Domisili') ||
            msg.includes('Kelurahan Domisili')
        );

        if (domicileErrors.length > 0) {
          console.log('🏠 Domicile address validation errors detected, attempting to auto-fill...');
          try {
            // Fill domicile address fields using the same resolved address data
            // Use the same address components we resolved for KTP
            let provinsi = '',
              kabupatenOrKota = '',
              kecamatan = '',
              kelurahan = '';

            const parsedNikData = parsedNik?.status === 'success' ? parsedNik.data : null;
            if (!parsedNikData) {
              throw new Error(
                `❌ Failed to determine address: parsed NIK data is not available ` +
                  `(nik=${fixedData.nik || '<unknown>'}, alamat=${fixedData.alamat || '<unknown>'})`
              );
            }

            console.log(`Resolving exact kelurahan for address: ${fixedData.alamat}`);
            const resolvedAddress = await findExactKelurahanFromAddress(parsedNikData, fixedData.alamat);

            if (!resolvedAddress) {
              throw new Error(
                `❌ Failed to determine address: resolver returned no result ` +
                  `(nik=${fixedData.nik || '<unknown>'}, alamat=${fixedData.alamat || '<unknown>'})`
              );
            }

            if (resolvedAddress.geocoded) {
              fixedData._address = resolvedAddress.geocoded.raw || resolvedAddress.geocoded;
              console.log('Geocoder result:', resolvedAddress.geocoded);
            }

            console.log('Exact kelurahan resolver result:', {
              source: resolvedAddress.source,
              name: resolvedAddress.name,
              id: resolvedAddress.id
            });

            provinsi = resolvedAddress.result?.provinsi || parsedNikData.provinsi || '';
            kabupatenOrKota = resolvedAddress.result?.kotakab || parsedNikData.kotakab || '';
            kecamatan =
              resolvedAddress.result?.kecamatan || (parsedNikData as any).kecamatan || parsedNikData.namaKec || '';
            kelurahan = resolvedAddress.result?.kelurahan || resolvedAddress.name || '';

            if (isEmpty(kelurahan)) {
              throw new Error(
                `❌ Failed to determine kelurahan: resolver returned no kelurahan ` +
                  `(nik=${fixedData.nik || '<unknown>'}, alamat=${fixedData.alamat || '<unknown>'})`
              );
            }

            if (typeof kelurahan !== 'string' || isEmpty(kelurahan)) {
              console.log({ provinsi, kotakab: kabupatenOrKota, kecamatan, kelurahan });
              throw new Error('kelurahan should be string');
            }

            if (isEmpty(provinsi) || isEmpty(kabupatenOrKota) || isEmpty(kecamatan) || isEmpty(kelurahan)) {
              throw new Error(
                `Missing required address fields: provinsi='${provinsi}', kotakab='${kabupatenOrKota}', ` +
                  `kecamatan='${kecamatan}', kelurahan='${kelurahan}'`
              );
            }

            console.log(`Inputting DOMICILE address ${provinsi} -> ${kabupatenOrKota} -> ${kecamatan} -> ${kelurahan}`);

            // Fill domicile address fields
            for (const [containerSelector, value] of [
              ['#field_item_provinsi_domisili_id input[type="text"]', ucwords(provinsi)],
              ['#field_item_kabupaten_domisili_id input[type="text"]', ucwords(kabupatenOrKota)],
              ['#field_item_kecamatan_domisili_id input[type="text"]', ucwords(kecamatan)],
              ['#field_item_kelurahan_domisili_id input[type="text"]', ucwords(kelurahan)],
              ['#field_item_alamat_domisili textarea', fixedData.alamat]
            ] as const) {
              if (containerSelector.endsWith('textarea')) {
                await page.waitForSelector(containerSelector, { visible: true });
                await page.type(containerSelector, value, { delay: 100 });
              } else {
                await typeAndTrigger(page, containerSelector, value);
              }
              await sleep(200);
            }

            console.log('✅ Domicile address filled, re-clicking save button...');

            // Re-click save button after filling address
            await page.evaluate(() => {
              const el = document.querySelector('#save');
              if (el) {
                el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
              }
            });

            // Wait for validation to clear with retry loop
            let recheckAlert = { result: false, contents: [] as string[] };
            for (let attempt = 1; attempt <= 3; attempt++) {
              await sleep(500);
              recheckAlert = await isInvalidAlertVisible(page);
              if (!recheckAlert.result) {
                console.log(`✅ Validation cleared after auto-fill (attempt ${attempt})`);
                break;
              }
              console.log(
                `⚠️ Still has validation errors after auto-fill (attempt ${attempt}): ${recheckAlert.contents.join(' | ')}`
              );
            }
            if (recheckAlert.result) {
              throw new Error(
                `Form validation failed - required fields not filled after auto-fill: ${recheckAlert.contents.join('; ')}`
              );
            }
          } catch (fillError) {
            console.error('Failed to auto-fill domicile address:', fillError);
            throw new Error(
              `Form validation failed - required fields not filled: ${invalidAlertState.contents.join('; ')}`
            );
          }
        } else {
          // Could throw an error, or wait for user to fix, or just log and continue
          // For now, throw to prevent hanging on modal that won't appear
          throw new Error(
            `Form validation failed - required fields not filled: ${invalidAlertState.contents.join('; ')}`
          );
        }
      }

      // Validate warning alert after all input finished (before waiting for modals)
      // This ensures no Kendo UI validation tooltips are visible before proceeding
      await sleep(500);
      const finalValidationCheck = await isInvalidAlertVisible(page);
      if (finalValidationCheck.result) {
        console.log(
          `⚠️ Validation errors still present before modal wait: ${finalValidationCheck.contents.join(' | ')}`
        );
        throw new Error(
          `Form validation failed - required fields not filled before modal: ${finalValidationCheck.contents.join('; ')}`
        );
      }
      console.log('✅ All validation checks passed, proceeding to wait for modals...');

      // First: Wait for pre-save confirmation modal ("Apakah Anda yakin telah mengisi data dengan benar?")
      console.log('Waiting for pre-save confirmation modal...');
      await page.waitForSelector('#dialogconfirm_wnd_title', { visible: true, timeout: 10000 });
      await sleep(1000);

      // Verify it's the pre-save confirmation modal
      const isSubmitModal = await isSubmitModalConfirmationVisible(page);
      if (!isSubmitModal) {
        throw new Error('❌ Pre-save confirmation modal not found or text mismatch');
      }

      // Click "Ya" button on pre-save modal (needs double-click due to bug)
      console.log('Clicking "Ya" on pre-save confirmation modal (first click)...');
      const yesButton1 = await page.waitForSelector('#dialogconfirm #yesButton', { visible: true, timeout: 5000 });
      await yesButton1.click();

      // Wait a bit and re-check if modal is still visible before second click
      // (bug workaround - if bug fixed in future, single click will close modal)
      await sleep(500);
      const modalStillVisible = await page
        .$eval('#dialogconfirm_wnd_title', (el) => (el as HTMLElement).offsetParent !== null)
        .catch(() => false);
      if (modalStillVisible) {
        console.log('Clicking "Ya" on pre-save confirmation modal (second click - modal still open)...');
        const yesButton1b = await page.waitForSelector('#dialogconfirm #yesButton', { visible: true, timeout: 5000 });
        await yesButton1b.click();
      } else {
        console.log('Modal already closed after first click (bug may be fixed)');
      }

      // Wait for pre-save modal to close
      await page.waitForSelector('#dialogconfirm_wnd_title', { hidden: true, timeout: 5000 }).catch(() => {});
      await sleep(1000);

      // Second: Wait for post-save confirmation modal ("Validasi NIK dan Tanggal Skrining")
      // This modal asks if you want to save anyway because NIK was already registered on a different date
      // Note: This modal doesn't always appear - sometimes the form submits successfully without it
      console.log('Waiting for post-save confirmation modal (optional)...');
      let postSaveModalAppeared = false;
      try {
        await page.waitForSelector('#dialogconfirm_wnd_title', { visible: true, timeout: 3000 });
        await sleep(500);

        // Verify it's the save confirmation modal
        const isSaveModal = await isSaveConfirmationModalVisible(page);
        if (isSaveModal) {
          postSaveModalAppeared = true;
        } else {
          // Some other modal appeared, not the save confirmation - wait for it to close
          console.log('Different modal appeared, waiting for it to close...');
          await page.waitForSelector('#dialogconfirm_wnd_title', { hidden: true, timeout: 5000 }).catch(() => {});
        }
      } catch {
        // Timeout - modal didn't appear within 3 seconds, which is normal
        console.log('Post-save confirmation modal did not appear (form may have submitted directly)');
      }

      if (postSaveModalAppeared) {
        // Click "Ya" button to confirm saving
        console.log('Clicking "Ya" on post-save confirmation modal...');
        const yesButton2 = await page.waitForSelector('#dialogconfirm #yesButton', { visible: true, timeout: 5000 });
        await yesButton2.click();

        // Wait for modal title to disappear (modal closed)
        await page.waitForSelector('#dialogconfirm_wnd_title', { hidden: true, timeout: 5000 }).catch(() => {});
        await sleep(1500);
      }
    } else {
      console.warn('⚠️\tData processed but not submitted:', fixedData, '\n');
      await waitEnter('Please manually submit the form, then press Enter to continue...');
    }

    // Wait for success notification regardless of auto/manual submit path
    const succeeded = await waitForSuccessNotification(page);
    if (!succeeded) {
      return {
        status: 'error',
        reason: 'success_notification_timeout',
        description: 'Timed out waiting for success notification after 5 minutes.'
      };
    }

    // Capture final form values after submission
    console.log(`Getting form values for NIK: ${NIK} after submission...`);
    fixedData.formValues = await getNormalizedFormValues(page);

    console.log(`📝 [DB] Writing success log for NIK: ${NIK}`);
    await database.addLog({
      id: getNumbersOnly(NIK),
      data: { ...fixedData, status: 'success' },
      message: `Data for NIK: ${NIK} submitted successfully.`
    });
    console.log(`✅ [DB] Success log written for NIK: ${NIK}`);
    console.log('✅\tData submitted successfully:', fixedData);
    return {
      status: 'success',
      data: fixedData
    };
  } finally {
    try {
      locker.unlock();
    } catch (_err) {
      void _err;
    }
  }
}
