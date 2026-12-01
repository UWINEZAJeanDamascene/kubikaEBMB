'use strict';

const DAY_MS = 24 * 60 * 60 * 1000;

function registrationFailure(registration, now = new Date()) {
  if (!registration || !String(registration.registrationNumber || '').trim() || !registration.verifiedAt || !registration.verifiedById) {
    return {
      code: 'PHARMACY_PHARMACIST_REGISTRATION_REQUIRED',
      message: 'A tenant administrator must record and verify your pharmacist registration before reviewing or dispensing prescriptions.',
    };
  }
  const expiry = registration.licenseExpiresAt instanceof Date
    ? registration.licenseExpiresAt
    : new Date(registration.licenseExpiresAt);
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (Number.isNaN(expiry.getTime()) || expiry.getTime() < today.getTime()) {
    return {
      code: 'PHARMACY_PHARMACIST_REGISTRATION_EXPIRED',
      message: 'Your pharmacist registration is expired. Update its expiry date in Pharmacy setup before reviewing or dispensing prescriptions.',
    };
  }
  return null;
}

async function getPharmacistRegistration(client, companyId, userId) {
  if (!userId || !client?.pharmacyRegisteredPharmacist?.findFirst) return null;
  return client.pharmacyRegisteredPharmacist.findFirst({
    where: { companyId: String(companyId), userId: String(userId) },
    select: {
      registrationNumber: true,
      licenseExpiresAt: true,
      verifiedAt: true,
      verifiedById: true,
    },
  });
}

async function isRegisteredPharmacist(client, companyId, userId, now = new Date()) {
  const registration = await getPharmacistRegistration(client, companyId, userId);
  return { registration, failure: registrationFailure(registration, now) };
}

module.exports = {
  getPharmacistRegistration,
  isRegisteredPharmacist,
  registrationFailure,
};
