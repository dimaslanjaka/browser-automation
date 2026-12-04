import { typeAndTrigger, waitForDomStable, isElementExist, isElementVisible } from '../../puppeteer_utils.js';
import { extractNumericWithComma, getNumbersOnly, sleep } from '../../utils/index.js';
import { ucwords } from '../../utils/string.js';
import { findExactKelurahanFromAddress } from '../../address/index.js';
import { setDatepickerValue, selectDateWithUI } from './datePicker.js';
import { isInvalidAlertVisible } from './isInvalidAlertVisible.js';

const NIK_MAX_ATTEMPTS = 3;
const TYPE_DELAY_MS = 100;

const GENDER_LABELS = { L: 'Laki-laki', P: 'Perempuan' };

/** Focuses an element and types into it character-by-character. */
async function typeSlow(page, selector, value) {
  await page.focus(selector);
  await page.type(selector, value, { delay: TYPE_DELAY_MS });
}

/** Builds the "(nik=..., alamat=...)" suffix used by address error messages. */
const describeRecord = (fixedData) =>
  `(nik=${fixedData.nik || '<unknown>'}, alamat=${fixedData.alamat || '<unknown>'})`;

/**
 * Fills all "Tidak" (No) fields in the skrining form, including gender-specific,
 * age-specific (balita), diabetes, batuk, and CXR fields.
 *
 * @param {import('../../puppeteer/context/PageContext.js').PuppeteerPageType} page - Puppeteer page or PageContext instance
 * @param {Object} ctx - Context derived from the patient record and page state
 * @param {string} ctx.gender - Gender of the patient
 * @param {number} ctx.age - Age of the patient
 * @param {boolean} ctx.hasDiabetes - Whether the patient has diabetes
 * @param {boolean} ctx.hasBatuk - Whether the patient has cough
 * @returns {Promise<void>}
 */
export async function fillTidak(page, ctx) {
  // Always-Tidak fields
  const selectors = [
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

  // Risiko kehamilan only applies to perempuan
  if (ctx.gender.toLowerCase().trim() === 'perempuan') {
    selectors.push('#field_item_risiko_9_id input[type="text"]');
  }

  for (const selector of selectors) {
    console.log(`Filling ${selector} with "Tidak"`);
    await typeAndTrigger(page, selector, 'Tidak', { skip: true });
  }

  // Diabetes: Ya or Tidak
  const diabetesAnswer = ctx.hasDiabetes ? 'Ya' : 'Tidak';
  console.log(`Filling diabetes field with "${diabetesAnswer}"`);
  await typeAndTrigger(page, '#field_item_risiko_6_id input[type="text"]', diabetesAnswer);

  // Gejala balita fields are conditionally rendered
  if (ctx.age < 18) {
    console.log('Filling balita-specific fields with "Tidak" since age is under 18');
    // NOTE: gejala_1_4 uses the `form_item_` prefix in the original code. Kept as-is;
    // verify against the real DOM, it may be a typo for `field_item_`.
    const gejalaBalitaSelectors = [
      '#field_item_gejala_1_1_id input[type="text"]',
      '#field_item_gejala_1_3_id input[type="text"]',
      '#form_item_gejala_1_4_id input[type="text"]',
      '#field_item_gejala_1_5_id input[type="text"]'
    ];

    for (const selector of gejalaBalitaSelectors) {
      if (!(await isElementExist(page, selector))) continue;

      const visible = await isElementVisible(page, selector);
      console.log(`${selector} is visible: ${visible}`);
      if (!visible) continue;

      console.log(`Filling ${selector} with "Tidak"`);
      await typeAndTrigger(page, selector, 'Tidak');
      await sleep(200);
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
 * Fills the date entry (tanggal entry) field using the date picker.
 *
 * @param {import('../../puppeteer/context/PageContext.js').PuppeteerPageType} page - Puppeteer page or PageContext instance
 * @param {string} dateValue - Date string in DD/MM/YYYY format
 * @returns {Promise<void>}
 */
export async function fillDateEntry(page, dateValue) {
  try {
    await setDatepickerValue(page, dateValue);
    await selectDateWithUI(page, dateValue, { skipMonthNavigation: true });
    await page.waitForSelector('#nik', { visible: true });
    await sleep(1000);
  } catch (error) {
    const description = error instanceof Error ? error.message : String(error);
    console.error('Failed to set or select tanggal entry date:', description);
    throw new Error(`Failed to set or select tanggal entry date: ${description}`);
  }
}

/**
 * Fills the NIK field with retry logic.
 *
 * @param {import('../../puppeteer/context/PageContext.js').PuppeteerPageType} page - Puppeteer page or PageContext instance
 * @param {string} nik - NIK value to enter
 * @returns {Promise<void>}
 */
export async function FillNik(page, nik) {
  const nikToEnter = getNumbersOnly(nik);

  for (let attempt = 1; attempt <= NIK_MAX_ATTEMPTS; attempt++) {
    await page.focus('#nik');

    // Clear the input field
    await page.evaluate(() => {
      const input = document.querySelector('#nik');
      if (input) {
        input.value = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });

    // Type the new value
    await page.type('#nik', nikToEnter, { delay: TYPE_DELAY_MS });

    // Trigger input and change events
    await page.evaluate(() => {
      const input = document.querySelector('#nik');
      if (input) {
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    await sleep(300);

    // ALWAYS press Tab to trigger validation (resolves "Kolom NIK harus diisi")
    await page.keyboard.press('Tab');
    await sleep(300);

    const nikValue = await page.$eval('#nik', (el) => el.value);
    if (nikValue?.trim()) {
      console.log(`✅ NIK set successfully on attempt ${attempt}: ${nikValue}`);
      break;
    }

    console.log(`⚠️ NIK field empty on attempt ${attempt}, retrying...`);
    await sleep(500);
  }

  // 👉 Final auto-fix: verify NIK is still present after a short delay
  // (resolves "Kolom NIK harus diisi" if field was cleared by page behavior)
  await sleep(1000);
  const finalCheck = await page.$eval('#nik', (el) => el.value);
  if (!finalCheck?.trim()) {
    console.log('⚠️ NIK field became empty – applying final auto-fix...');
    try {
      await page.focus('#nik');
      // Set value via JavaScript (more robust than typing) and trigger events
      await page.evaluate((val) => {
        const input = document.querySelector('#nik');
        if (input) {
          input.value = val;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }, nikToEnter);
      await page.keyboard.press('Tab');
      await sleep(500);
      const recheck = await page.$eval('#nik', (el) => el.value);
      if (recheck?.trim()) {
        console.log(`✅ NIK final auto-fix succeeded: ${recheck}`);
      } else {
        console.warn('⚠️ NIK final auto-fix failed: field still empty');
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      console.warn(`⚠️ NIK final auto-fix error:`, errorMsg);
    }
  } else {
    console.log(`✅ NIK verified after delay: ${finalCheck.trim()}`);
  }

  await waitForDomStable(page, 5000, 60000);
}

/**
 * Resolves a patient's address via geocoding (with parsed-NIK fallback), validates all
 * required components, then types them into the KTP or Domicile address fields on the form.
 *
 * Mutates `fixedData._address` with the raw geocoder result when available.
 *
 * @param {import('../../puppeteer/context/PageContext.js').PuppeteerPageType} page - Puppeteer page or PageContext instance
 * @param {Object} fixedData - The fixed/normalized row data (mutated to store `_address`)
 * @param {Object} parsedNik - Parsed NIK result used as fallback when geocoding is incomplete
 * @param {Object} [options] - Options
 * @param {boolean} [options.isDomisili=false] - Whether to fill domicile address fields instead of KTP
 * @returns {Promise<void>}
 * @throws If address components cannot be resolved or required fields remain empty
 */
export async function FillAlamat(page, fixedData, parsedNik, { isDomisili = false } = {}) {
  if (!fixedData.alamat) {
    throw new Error("❌ Failed to take the patient's address");
  }

  const recordInfo = describeRecord(fixedData);

  const parsedNikData = parsedNik?.status === 'success' ? parsedNik.data : null;
  if (!parsedNikData) {
    throw new Error(`❌ Failed to determine address: parsed NIK data is not available ${recordInfo}`);
  }

  console.log(`Resolving exact kelurahan for address: ${fixedData.alamat}`);
  const resolvedAddress = await findExactKelurahanFromAddress(parsedNikData, fixedData.alamat);

  if (!resolvedAddress) {
    throw new Error(`❌ Failed to determine address: resolver returned no result ${recordInfo}`);
  }

  if (resolvedAddress.geocoded) {
    fixedData._address = resolvedAddress.geocoded.raw || resolvedAddress.geocoded;
    console.log('Geocoder result:', resolvedAddress.geocoded);
  }

  const { source, name, id, result } = resolvedAddress;
  console.log('Exact kelurahan resolver result:', { source, name, id });

  const provinsi = result?.provinsi || parsedNikData.provinsi || '';
  const kabupatenOrKota = result?.kotakab || parsedNikData.kotakab || '';
  const kecamatan = result?.kecamatan || parsedNikData.kecamatan || parsedNikData.namaKec || '';
  const kelurahan = result?.kelurahan || name || '';
  const debugParts = { provinsi, kotakab: kabupatenOrKota, kecamatan, kelurahan };

  if (!kelurahan) {
    throw new Error(`❌ Failed to determine kelurahan: resolver returned no kelurahan ${recordInfo}`);
  }

  if (typeof kelurahan !== 'string') {
    console.log(debugParts);
    throw new Error('kelurahan should be string');
  }

  if (!provinsi || !kabupatenOrKota || !kecamatan) {
    throw new Error(
      `Missing required address fields: provinsi='${provinsi}', kotakab='${kabupatenOrKota}', ` +
        `kecamatan='${kecamatan}', kelurahan='${kelurahan}'`
    );
  }

  const typeLabel = isDomisili ? 'DOMICILE' : 'KTP';
  console.log(`Inputting ${typeLabel} address ${provinsi} -> ${kabupatenOrKota} -> ${kecamatan} -> ${kelurahan}`);

  const suffix = isDomisili ? 'domisili' : 'ktp';
  const locationFields = [
    [`#field_item_provinsi_${suffix}_id input[type="text"]`, ucwords(provinsi)],
    [`#field_item_kabupaten_${suffix}_id input[type="text"]`, ucwords(kabupatenOrKota)],
    [`#field_item_kecamatan_${suffix}_id input[type="text"]`, ucwords(kecamatan)],
    [`#field_item_kelurahan_${suffix}_id input[type="text"]`, ucwords(kelurahan)]
  ];

  for (const [selector, value] of locationFields) {
    await typeAndTrigger(page, selector, value);
    await sleep(200);
  }

  // Street address is a plain textarea: clear it first to prevent duplicate addresses
  const textareaSelector = `#field_item_alamat_${suffix} textarea`;
  await page.waitForSelector(textareaSelector, { visible: true });
  await page.$eval(textareaSelector, (el) => {
    el.value = '';
  });
  await page.type(textareaSelector, fixedData.alamat, { delay: TYPE_DELAY_MS });
  await sleep(200);

  const invalidAlert = await isInvalidAlertVisible(page);
  if (invalidAlert.result) {
    const addressErrors = invalidAlert.contents.filter((item) => item.toLowerCase().includes('kabupaten'));
    if (addressErrors.length > 0) {
      console.log(debugParts);
      throw new Error(`Address validation error: ${addressErrors.join('; ')}`);
    }
  }
}

/**
 * Fills province and city fields with default Surabaya values if they are empty on the form.
 * Called after identity confirmation to guard against blank location data.
 *
 * @param {import('../../puppeteer/context/PageContext.js').PuppeteerPageType} page - Puppeteer page or PageContext instance
 * @param {string} province - Current province value read from the page
 * @param {string} city - Current city value read from the page
 * @returns {Promise<void>}
 */
export async function fillFallbackLocationIfEmpty(page, province, city) {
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
 * Fills the pekerjaan field.
 *
 * @param {import('../../puppeteer/context/PageContext.js').PuppeteerPageType} page - Puppeteer page or PageContext instance
 * @param {string} pekerjaan - Job/occupation value
 * @returns {Promise<void>}
 */
export async function fillPekerjaan(page, pekerjaan) {
  await typeAndTrigger(page, 'input[name="pekerjaan_id_input"]', pekerjaan);
}

/**
 * Fills required fields: nama, gender, tgl_lahir, pekerjaan, alamat, provinsi,
 * kabupaten/kota, kecamatan, kelurahan
 *
 * @param {import('../../puppeteer/context/PageContext.js').PuppeteerPageType} page - Puppeteer page or PageContext instance
 * @param {Object} params - Parameters for required fields
 * @param {string} params.nama - Patient name
 * @param {string} params.gender - Gender initial (L/P)
 * @param {string} params.tgl_lahir - Date of birth in DD/MM/YYYY format
 * @param {Object} params.fixedData - Fixed data object
 * @param {Object} params.parsedNik - Parsed NIK result
 * @returns {Promise<void>}
 */
export async function fillRequiredFields(page, { nama, gender, tgl_lahir, fixedData, parsedNik }) {
  if (!nama) {
    throw new Error("❌ Failed to take the patient's name");
  }

  await typeAndTrigger(page, '#field_item_nama_peserta input[name="nama_peserta"]', nama);
  await typeAndTrigger(page, '#field_item_jenis_kelamin_id input[type="text"]', GENDER_LABELS[gender] ?? gender);
  await typeAndTrigger(page, '#field_item_tgl_lahir input[type="text"]', tgl_lahir);
  await fillPekerjaan(page, fixedData.pekerjaan);
  await FillAlamat(page, fixedData, parsedNik);
}

/**
 * Fills the tempat skrining field with "Puskesmas".
 *
 * @param {import('../../puppeteer/context/PageContext.js').PuppeteerPageType} page - Puppeteer page or PageContext instance
 * @returns {Promise<void>}
 */
export async function fillTempatSkrining(page) {
  await typeAndTrigger(page, 'input[name="tempat_skrining_id_input"]', 'Puskesmas');
}

/**
 * Fills berat badan and tinggi badan fields.
 *
 * @param {import('../../puppeteer/context/PageContext.js').PuppeteerPageType} page - Puppeteer page or PageContext instance
 * @param {string|number} bb - Berat badan (weight)
 * @param {string|number} tb - Tinggi badan (height)
 * @returns {Promise<void>}
 */
export async function fillBeratTinggiBadan(page, bb, tb) {
  console.log(`Inputting berat badan (${bb}) dan tinggi badan (${tb})`);
  await typeSlow(page, '#field_item_berat_badan input[type="text"]', extractNumericWithComma(bb));
  await typeSlow(page, '#field_item_tinggi_badan input[type="text"]', extractNumericWithComma(tb));
}

/**
 * Fills batuk keterangan field when batuk is present.
 *
 * @param {import('../../puppeteer/context/PageContext.js').PuppeteerPageType} page - Puppeteer page or PageContext instance
 * @param {string} batuk - Batuk value from fixedData
 * @returns {Promise<void>}
 */
export async function fillBatukKeterangan(page, batuk) {
  if (!batuk) return;

  await typeAndTrigger(page, '#field_item_gejala_2_1_id input[type="text"]', 'Ya');
  await typeAndTrigger(page, '#field_item_gejala_2_2_id textarea', batuk.replace(/ya,/, 'batuk'));
}
