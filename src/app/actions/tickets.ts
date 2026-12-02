"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { Prisma } from "@prisma/client";
import {
  FulfillmentStatus,
  TicketFulfillmentStatus,
  POPaymentMethod,
  DODeliveryMethod,
  DOStatus,
  NotificationType,
  PaymentStatus,
  PaymentType,
  POStatus,
  TicketPriority,
  TicketCategoryHint,
  TicketFieldCategory,
  TicketRequestCategory,
  TicketStatus,
  TicketType,
  UserRole,
  DirectStockPurchaseStatus,
} from "@prisma/client";
import { auth } from "../../../auth";
import {
  canOperateFinanceActions,
  canOperateLogisticsActions,
} from "@/lib/user-access";
import { prisma } from "@/lib/prisma";
import { connectToMongoDB } from "@/lib/mongoose";
import Cashflow from "@/models/cashflow";
import DirectStockPurchase from "@/models/direct-stock-purchase";
import DocumentNumberSequence from "@/models/document-number-sequence";
import FinanceAccount from "@/models/finance-account";
import Notification from "@/models/notification";
import PaymentTransaction from "@/models/payment-transaction";
import Ticket from "@/models/ticket";
import TicketAuditLog from "@/models/ticket-audit-log";
import User from "@/models/user";
import {
  Invoice,
  KOItem,
  OrderConfirmation,
  POItem,
  TicketItem,
  DeliveryOrder,
  EquipmentRental,
  MaterialDelivery,
  OperationalDocument,
  StockItem,
} from "@/models/finance-records";
import PurchaseOrder from "@/models/purchase-order";
import {
  HOUSE_RENTAL_REQUEST_TYPE,
  RENTAL_PERIOD_TYPES,
  RENTAL_USAGE_SCOPES,
  VEHICLE_RENTAL_REQUEST_TYPE,
  type RentalPeriodType,
  type RentalUsageScope,
} from "@/lib/equipment-request";
import {
  decimalFromScaledInteger,
  scaledIntegerFromDecimal,
} from "@/lib/scaled-decimal";
import { resolveVendorBankAccount } from "@/lib/vendor-bank-accounts";
import { nextDocumentNumber } from "@/lib/documents/numbering";
import {
  generateRandomCode,
  generateAvailablePublicCode,
  isValidPublicCode,
} from "@/lib/documents/random-code";
import { lockTicketDeliveryOrderCreation } from "@/lib/documents/lock-ticket-delivery-order";
import {
  lockTicketFulfillment,
  normalizeTicketStockValue,
  syncTicketStatus,
  ticketStockItemKey,
} from "@/lib/ticket-utils";
import {
  getJakartaDateOnlyUtc,
  roundMaterialNumber,
} from "@/lib/material-contracts";
import { sendNotification } from "@/lib/notifications";
import { sendPushNotification } from "@/lib/push-notifications";
import { receivePurchaseOrderStock } from "@/lib/logistics/receive-purchase-order-stock";
import { receivePurchaseOrderStockMongo } from "@/lib/logistics/receive-purchase-order-stock-mongodb";
import {
  DirectStockPurchasePhotoValidationError,
  removeDirectStockPurchasePhoto,
  saveDirectStockPurchasePhoto,
} from "@/lib/direct-stock-purchase-photos";
import { MAX_DIRECT_STOCK_PURCHASE_RECEIPT_PHOTOS } from "@/lib/direct-stock-purchase-photo-config";
import { acquireMongoTransactionLock } from "@/lib/mongo-transaction-lock";
import {
  CloudinaryPhotoValidationError,
  CloudinaryConfigurationError,
  isCloudinaryPhotoUrl,
  removeCloudinaryPhoto,
  uploadCloudinaryPhoto,
} from "@/lib/cloudinary-photos";
import {
  CloudinaryRawFileValidationError,
  removeCloudinaryRawFile,
  uploadCloudinaryRawFile,
} from "@/lib/cloudinary-raw-files";
import { CloudinaryPrivatePdfValidationError } from "@/lib/cloudinary-private-pdfs";
import {
  removeTicketReceipt,
  saveTicketReceipt,
} from "@/lib/ticket-receipts";
import { VEHICLE_FUEL_EFFICIENCY_KM_PER_LITER } from "@/lib/vehicle-fuel";
import { isFinancePaymentProofUrl } from "@/lib/finance-payment-proofs";
import { isFinanceCashflowProofUrl } from "@/lib/finance-cashflow";
import {
  getFinancePaymentProofMimeType,
  normalizeFinancePaymentProofFile,
} from "@/lib/finance-payment-proof-file";
import { FINANCE_PAYMENT_PROOF_CLOUDINARY_FOLDER } from "@/lib/finance-payment-proof-config";
import {
  vendorInvoiceInputSchema,
  type VendorInvoiceInput,
} from "@/lib/invoice-input";
import { formatVendorBankAccount } from "@/lib/vendor-bank-accounts";
import { isPurchaseOrderInvoiceUrl } from "@/lib/purchase-order-invoices";
import { PURCHASE_ORDER_INVOICE_CLOUDINARY_FOLDER } from "@/lib/purchase-order-invoice-config";
import { isTicketRequestReceiptUrl } from "@/lib/ticket-request-receipts";
import { REQUEST_DOCUMENT_CLOUDINARY_FOLDER } from "@/lib/request-document-config";
import { normalizeFinanceAssetKind, type FinanceDocKind } from "@/lib/asset-codes";
import type { AssetUploadContext } from "@/lib/file-storage";
import { isAssetUrlReferencedInDb } from "@/lib/asset-references";
import { isCloudinaryPrivateTicketReceiptPdf } from "@/lib/cloudinary-private-pdfs";

const MAX_FINANCE_PAYMENT_PROOFS = 5;
const MAX_FINANCE_PAYMENT_PROOF_SIZE = 5 * 1024 * 1024;

type FinancePaymentProofInput = File | File[] | string;

function isValidFinancePaymentProofInput(
  proof: FinancePaymentProofInput,
): boolean {
  if (typeof proof === "string") {
    return isFinancePaymentProofUrl(proof);
  }
  const files = Array.isArray(proof) ? proof : [proof];
  return (
    files.length > 0 &&
    files.length <= MAX_FINANCE_PAYMENT_PROOFS &&
    files.every(
      (file) =>
        file instanceof File &&
        file.size > 0 &&
        file.size <= MAX_FINANCE_PAYMENT_PROOF_SIZE &&
        getFinancePaymentProofMimeType(file) !== null,
    )
  );
}

async function storeFinancePaymentProof(
  proof: File | string,
  context?: AssetUploadContext,
): Promise<{ url: string; newlyUploaded: boolean }> {
  if (typeof proof === "string") {
    if (!isFinancePaymentProofUrl(proof)) {
      throw new Error("URL bukti transfer Cloudinary tidak valid.");
    }
    return { url: proof, newlyUploaded: false };
  }
  const normalizedProof = normalizeFinancePaymentProofFile(proof);
  if (!normalizedProof) {
    throw new Error("Format bukti pembayaran harus PDF, JPG, PNG, atau WEBP.");
  }
  const uploadContext: AssetUploadContext = {
    ...context,
    kind: context?.kind ?? "BKT",
  };
  if (normalizedProof.type === "application/pdf") {
    return {
      url: await saveTicketReceipt(normalizedProof, uploadContext),
      newlyUploaded: true,
    };
  }
  const uploaded = await uploadCloudinaryPhoto(
    normalizedProof,
    FINANCE_PAYMENT_PROOF_CLOUDINARY_FOLDER,
    undefined,
    uploadContext,
  );
  if (!isFinancePaymentProofUrl(uploaded.secureUrl)) {
    throw new Error("Cloudinary mengembalikan URL foto bukti yang tidak valid.");
  }
  return { url: uploaded.secureUrl, newlyUploaded: true };
}

async function storeFinancePaymentProofs(
  proof: FinancePaymentProofInput,
  context?: AssetUploadContext,
): Promise<{ urls: string[]; newlyUploadedUrls: string[] }> {
  if (!isValidFinancePaymentProofInput(proof)) {
    throw new Error(
      "Pilih 1-5 bukti pembayaran PDF/JPG/PNG/WEBP, maksimal 5 MB per file.",
    );
  }
  const proofs = Array.isArray(proof) ? proof : [proof];
  const storedUrls: string[] = [];
  const newlyUploadedUrls: string[] = [];
  try {
    for (const file of proofs) {
      const stored = await storeFinancePaymentProof(file, context);
      storedUrls.push(stored.url);
      if (stored.newlyUploaded) {
        newlyUploadedUrls.push(stored.url);
      }
    }
    return { urls: storedUrls, newlyUploadedUrls };
  } catch (error) {
    await removeFinancePaymentProofs(newlyUploadedUrls);
    throw error;
  }
}

async function removeFinancePaymentProofs(urls: string[]): Promise<void> {
  await Promise.all(
    urls.map(async (url) => {
      try {
        if (url.includes("/raw/upload/")) {
          await removeCloudinaryRawFile(url);
        } else {
          await removeTicketReceipt(url);
        }
      } catch (error) {
        console.error("Failed to remove an unreferenced payment proof:", error);
      }
    }),
  );
}

type TicketItemInput = {
  stockItemId?: string;
  itemName: string;
  quantity: number;
  unit: string;
  estimatedCost?: number | null;
  categoryHint?: TicketCategoryHint;
  expectedDeliveryDate?: string | null;
  materialContractId?: string | null;
};

export type TicketRentalDetailsInput = {
  rentalType: "HOUSE" | "VEHICLE";
  usageScope?: RentalUsageScope;
  assetName: string;
  propertyAddress?: string | null;
  landlordName?: string | null;
  landlordPhone?: string | null;
  occupantCount?: number | null;
  codeOrPlate?: string | null;
  periodType?: RentalPeriodType;
  startDate?: string | null;
  endDate?: string | null;
  duration?: number | null;
};

export type CreateTicketInput = {
  title: string;
  description?: string;
  type: TicketType;
  requestCategory?: TicketRequestCategory;
  fieldCategory?: TicketFieldCategory;
  priority: TicketPriority;
  projectId?: string;
  moverAssigneeId?: string;
  attachmentUrl?: string;
  recipientName?: string;
  bankName?: string;
  accountNumber?: string;
  requestPaymentMethod?: POPaymentMethod;
  transferDestination?: string;
  requestPaymentDescription?: string;
  relatedDocumentNumbers?: string;
  deliveryReceiptFile?: File;
  requestedAmount?: number;
  receiptFiles?: File[];
  proofDocType?: FinanceDocKind | string;
  deliveryProofDocType?: FinanceDocKind | string;
  items: TicketItemInput[];
  submitImmediately?: boolean;
  rentalDetails?: TicketRentalDetailsInput;
};

export type TicketActionResult = {
  success: boolean;
  message: string;
  fallbackRequired?: boolean;
  ticketId?: string;
  ticketNumber?: string;
  purchaseNumber?: string;
  documentNumber?: string;
  invoiceId?: string;
  publicCode?: string;
  movers?: { id: string; name: string }[];
  vehicles?: {
    id: string;
    plateNumber: string;
    vehicleType: string;
    brand: string | null;
    modelName: string | null;
  }[];
  stockAvailability?: {
    ticketItemId: string;
    itemName: string;
    quantity: number;
    unit: string;
    stockItemId: string | null;
    stockItemSku: string | null;
    hasCatalogLink: boolean;
    availableQuantity: string;
    ready: boolean;
    pendingPurchaseNumber?: string;
    message?: string;
  }[];
  readyItemIds?: string[];
  needsOrderItemIds?: string[];
  moverAssigneeId?: string | null;
  stockItem?: {
    id: string;
    sku: string;
    name: string;
    unit: string;
    unitPrice: string;
  };
};

export type ShippingDocumentOptions = {
  purchaseOrders: Array<{
    id: string;
    poNumber: string;
    vendorName: string;
    status: POStatus;
    deliveryOrders: Array<{
      doNumber: string;
      publicCode: string;
    }>;
  }>;
};

const LOGISTICS_DB_ROLES = [UserRole.LOGISTICS, "KOORDINATOR_LOGISTIK"];

const actionFailure = (message: string): TicketActionResult => ({
  success: false,
  message,
});

const warehouseInsufficientMessage =
  "Stok gudang tidak mencukupi untuk memenuhi permintaan ini.";

type WarehouseReservation = {
  stockItemId: string;
  name: string;
  unit: string;
  quantity: number;
  unitPrice: Prisma.Decimal;
};

function evaluateWarehouseStock(
  ticketItems: {
    id: string;
    itemName: string;
    quantity: number;
    unit: string;
    stockItemId: string | null;
  }[],
  stockItems: {
    id: string;
    sku: string;
    name: string;
    unit: string;
    stockQuantity: bigint;
    unitPrice: bigint;
  }[],
): {
  available: true;
  reservations: Map<string, WarehouseReservation>;
  itemCodesByTicketItemId: Map<string, string>;
} | {
  available: false;
  fallbackRequired: boolean;
  message: string;
} {
  const normalize = (value: string) =>
    value.trim().replace(/\s+/g, " ").toLocaleLowerCase("id-ID");
  const reservations = new Map<string, WarehouseReservation>();
  const itemCodesByTicketItemId = new Map<string, string>();

  for (const ticketItem of ticketItems) {
    const linkedStockItem = ticketItem.stockItemId
      ? stockItems.find((stockItem) => stockItem.id === ticketItem.stockItemId)
      : undefined;
    const matches = ticketItem.stockItemId
      ? linkedStockItem
        ? [linkedStockItem]
        : []
      : stockItems.filter(
          (stockItem) =>
            normalize(stockItem.name) === normalize(ticketItem.itemName) &&
            normalize(stockItem.unit) === normalize(ticketItem.unit),
        );
    if (matches.length === 0) {
      return {
        available: false,
        fallbackRequired: true,
        message: ticketItem.stockItemId
          ? `SKU yang ditautkan ke barang "${ticketItem.itemName}" tidak ditemukan di katalog stok gudang. Tautkan ulang barang ke SKU yang benar.`
          : `Barang "${ticketItem.itemName}" (${ticketItem.unit}) belum terdaftar di katalog stok gudang.`,
      };
    }
    if (matches.length > 1) {
      return {
        available: false,
        fallbackRequired: false,
        message: `Barang "${ticketItem.itemName}" (${ticketItem.unit}) memiliki SKU ganda; perbaiki katalog sebelum menerbitkan DO.`,
      };
    }

    const stockItem = matches[0];
    itemCodesByTicketItemId.set(ticketItem.id, stockItem.sku);
    const current = reservations.get(stockItem.id);
    reservations.set(stockItem.id, {
      stockItemId: stockItem.id,
      name: stockItem.name,
      unit: stockItem.unit,
      quantity: (current?.quantity ?? 0) + ticketItem.quantity,
      unitPrice: decimalFromScaledInteger(stockItem.unitPrice),
    });
  }

  for (const reservation of reservations.values()) {
    const stockItem = stockItems.find(
      (item) => item.id === reservation.stockItemId,
    );
    const availableQuantity = stockItem
      ? decimalFromScaledInteger(stockItem.stockQuantity)
      : new Prisma.Decimal(0);
    if (!stockItem || availableQuantity.lessThan(reservation.quantity)) {
      return {
        available: false,
        fallbackRequired: true,
        message: `Stok "${reservation.name}" tidak mencukupi: tersedia ${availableQuantity.toString()} ${reservation.unit}, dibutuhkan ${reservation.quantity} ${reservation.unit}.`,
      };
    }
  }

  return { available: true, reservations, itemCodesByTicketItemId };
}

function evaluateWarehouseItemAvailability(
  ticketItems: {
    id: string;
    itemName: string;
    quantity: number;
    unit: string;
    stockItemId: string | null;
  }[],
  stockItems: {
    id: string;
    sku: string;
    name: string;
    unit: string;
    stockQuantity: bigint;
  }[],
) {
  const normalize = (value: string) =>
    value.trim().replace(/\s+/g, " ").toLocaleLowerCase("id-ID");
  const requiredByStockId = new Map<string, number>();
  const matchesByTicketItem = new Map<
    string,
    { stockItem: (typeof stockItems)[number] | null; message?: string }
  >();

  for (const ticketItem of ticketItems) {
    const linkedStockItem = ticketItem.stockItemId
      ? stockItems.find((stockItem) => stockItem.id === ticketItem.stockItemId)
      : undefined;
    const matches = ticketItem.stockItemId
      ? linkedStockItem
        ? [linkedStockItem]
        : []
      : stockItems.filter(
          (stockItem) =>
            normalize(stockItem.name) === normalize(ticketItem.itemName) &&
            normalize(stockItem.unit) === normalize(ticketItem.unit),
        );
    if (matches.length > 1) {
      return {
        success: false as const,
        message: `Barang "${ticketItem.itemName}" (${ticketItem.unit}) memiliki SKU ganda; perbaiki katalog sebelum melanjutkan.`,
      };
    }
    const stockItem = matches[0] ?? null;
    matchesByTicketItem.set(ticketItem.id, {
      stockItem,
      message: stockItem
        ? undefined
        : ticketItem.stockItemId
          ? `SKU yang ditautkan ke barang "${ticketItem.itemName}" tidak ditemukan di katalog stok. Tautkan ulang ke SKU yang benar.`
          : `Barang "${ticketItem.itemName}" (${ticketItem.unit}) belum terdaftar di katalog stok.`,
    });
    if (stockItem) {
      requiredByStockId.set(
        stockItem.id,
        (requiredByStockId.get(stockItem.id) ?? 0) + ticketItem.quantity,
      );
    }
  }

  return {
    success: true as const,
    items: ticketItems.map((ticketItem) => {
      const match = matchesByTicketItem.get(ticketItem.id)!;
      const availableQuantity = match.stockItem
        ? decimalFromScaledInteger(match.stockItem.stockQuantity)
        : new Prisma.Decimal(0);
      const requiredQuantity = match.stockItem
        ? requiredByStockId.get(match.stockItem.id) ?? ticketItem.quantity
        : ticketItem.quantity;
      const ready =
        match.stockItem !== null &&
        availableQuantity.greaterThanOrEqualTo(requiredQuantity);
      return {
        ticketItemId: ticketItem.id,
        itemName: ticketItem.itemName,
        quantity: ticketItem.quantity,
        unit: ticketItem.unit,
        stockItemId: match.stockItem?.id ?? null,
        stockItemSku: match.stockItem?.sku ?? null,
        hasCatalogLink: Boolean(ticketItem.stockItemId),
        availableQuantity: availableQuantity.toString(),
        ready,
        message:
          match.message ??
          (ready
            ? undefined
            : `Stok tersedia ${availableQuantity.toString()} ${ticketItem.unit}; dibutuhkan ${requiredQuantity} ${ticketItem.unit}.`),
      };
    }),
  };
}

function allocatePaymentAmount(
  total: number,
  paid: number,
  paymentType: PaymentType,
  requestedAmount?: number,
) {
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(paid) || paid < 0) {
    throw new Error("Total tagihan tidak valid.");
  }

  const totalCents = Math.round(total * 100);
  const paidCents = Math.round(paid * 100);
  if (!Number.isSafeInteger(totalCents) || !Number.isSafeInteger(paidCents)) {
    throw new Error("Total tagihan tidak valid.");
  }
  const remainingCents = totalCents - paidCents;
  if (remainingCents <= 0) {
    throw new Error("Tagihan sudah lunas.");
  }

  const requestedAmountCents =
    typeof requestedAmount === "number" && Number.isFinite(requestedAmount)
      ? Math.round(requestedAmount * 100)
      : null;
  const amountCents =
    paymentType === PaymentType.FULL_PAYMENT
      ? remainingCents
      : requestedAmountCents ?? 0;
  if (
    !Number.isSafeInteger(amountCents) ||
    amountCents <= 0 ||
    (paymentType !== PaymentType.FULL_PAYMENT &&
      (requestedAmountCents === null ||
        Math.abs((requestedAmount ?? 0) * 100 - requestedAmountCents) >
          0.000001))
  ) {
    throw new Error(
      "Nominal pembayaran harus lebih besar dari nol dan maksimal dua angka desimal.",
    );
  }
  if (
    amountCents > remainingCents ||
    (paymentType !== PaymentType.FULL_PAYMENT &&
      amountCents >= remainingCents)
  ) {
    throw new Error(
      paymentType === PaymentType.FULL_PAYMENT
        ? "Nominal pelunasan tidak valid."
        : "Nominal DP/termin harus lebih kecil dari sisa tagihan.",
    );
  }

  return {
    amount: amountCents / 100,
    remainingAfter: (remainingCents - amountCents) / 100,
    isFullyPaid: amountCents === remainingCents,
  };
}

function isBoundedText(value: unknown, maxLength: number): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxLength
  );
}

function isTicketType(value: unknown): value is TicketType {
  return Object.values(TicketType).some((entry) => entry === value);
}

function isTicketPriority(value: unknown): value is TicketPriority {
  return Object.values(TicketPriority).some((entry) => entry === value);
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "P2002"
  );
}

function validHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

function isTicketNumberConflict(error: unknown): boolean {
  return (
    isUniqueConstraintError(error) ||
    (typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "P2034")
  );
}

async function retryTicketNumberTransaction<T>(
  operation: () => Promise<T>,
): Promise<T> {
  const maxAttempts = 30;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isTicketNumberConflict(error) || attempt === maxAttempts) {
        throw error;
      }
      const delay = Math.min(750, 50 * 2 ** Math.min(attempt - 1, 4));
      await new Promise((resolve) =>
        setTimeout(resolve, delay + Math.floor(Math.random() * 100)),
      );
    }
  }
  throw new Error("Ticket number transaction did not complete.");
}

async function nextTicketNumber(
  database: Pick<Prisma.TransactionClient, "documentNumberSequence">,
): Promise<string> {
  const now = new Date();
  const month = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const prefix = `TKT-${month}-`;

  const sequence = await database.documentNumberSequence.upsert({
    where: { kind_year: { kind: prefix, year: 0 } },
    update: { value: { increment: 1 } },
    create: { kind: prefix, year: 0, value: 1 },
    select: { value: true },
  });

  return `${prefix}${String(sequence.value).padStart(3, "0")}`;
}

export async function createLogisticsPurchaseOrder(input: {
  title: string;
  description?: string;
  projectId?: string;
  items: { stockItemId: string; quantity: number }[];
}): Promise<TicketActionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return actionFailure("Silakan masuk sebelum membuat PO.");
  }
  if (!canOperateLogisticsActions(session.user.role)) {
    return actionFailure("Hanya Logistik atau pimpinan berwenang yang dapat mengajukan PO material.");
  }
  if (
    !input ||
    typeof input.title !== "string" ||
    input.title.trim().length < 3 ||
    input.title.trim().length > 160 ||
    (input.projectId !== undefined &&
      (typeof input.projectId !== "string" ||
        input.projectId.length === 0 ||
        input.projectId.length > 64)) ||
    !Array.isArray(input.items) ||
    input.items.length < 1 ||
    input.items.length > 100 ||
    (input.description !== undefined &&
      (typeof input.description !== "string" ||
        input.description.length > 10000))
  ) {
    return actionFailure("Data PO tidak valid. Periksa judul dan item.");
  }

  const quantities = new Map<string, number>();
  for (const item of input.items) {
    if (
      !item ||
      typeof item.stockItemId !== "string" ||
      !item.stockItemId ||
      typeof item.quantity !== "number" ||
      !Number.isFinite(item.quantity) ||
      item.quantity <= 0 ||
      item.quantity > 1_000_000_000
    ) {
      return actionFailure("Jumlah dan barang pada PO tidak valid.");
    }
    const combinedQuantity =
      (quantities.get(item.stockItemId) ?? 0) + item.quantity;
    if (!Number.isFinite(combinedQuantity) || combinedQuantity > 1_000_000_000) {
      return actionFailure("Jumlah gabungan barang pada PO terlalu besar.");
    }
    quantities.set(item.stockItemId, combinedQuantity);
  }

  const [project, stockItems] = await Promise.all([
    input.projectId
      ? prisma.project.findUnique({
          where: { id: input.projectId },
          select: { id: true },
        })
      : Promise.resolve(null),
    prisma.stockItem.findMany({
      where: { id: { in: [...quantities.keys()] } },
      select: { id: true, name: true, unit: true, unitPrice: true },
    }),
  ]);
  if (input.projectId && !project) {
    return actionFailure("Proyek yang dipilih tidak ditemukan.");
  }
  if (stockItems.length !== quantities.size) {
    return actionFailure("Salah satu barang stok tidak ditemukan.");
  }

  const ticketItems = stockItems.map((item) => ({
    itemName: item.name,
    quantity: quantities.get(item.id)!,
    unit: item.unit,
    estimatedCost: decimalFromScaledInteger(item.unitPrice),
  }));
  const totalAmount = ticketItems.reduce(
    (total, item) =>
      total.plus(
        item.estimatedCost.times(item.quantity.toString()),
      ),
    new Prisma.Decimal(0),
  ).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (totalAmount.greaterThan("9999999999999999.99")) {
    return actionFailure("Total PO melebihi batas nilai yang dapat disimpan.");
  }

  let ticketNumber: string;
  try {
    ticketNumber = await retryTicketNumberTransaction(() =>
      nextTicketNumber(prisma).then((generatedNumber) =>
        prisma.$transaction(async (transaction) => {
      const ticketId = randomUUID();
      await transaction.ticket.create({
        data: {
          id: ticketId,
          ticketNumber: generatedNumber,
          title: input.title.trim(),
          description: input.description?.trim() || null,
          type: TicketType.MATERIAL,
          requestCategory: TicketRequestCategory.MATERIAL,
          priority: TicketPriority.MEDIUM,
          status: TicketStatus.PENDING_DIRECTOR,
          totalAmount: scaledIntegerFromDecimal(totalAmount),
          requesterId: session.user.id,
          projectId: project?.id,
          updatedAt: new Date(),
          items: {
            create: ticketItems.map((item) => ({
              itemName: item.itemName,
              quantity: item.quantity,
              unit: item.unit,
              estimatedCost: scaledIntegerFromDecimal(item.estimatedCost),
            })),
          },
              auditLogs: {
                create: {
                  id: randomUUID(),
                  userId: session.user.id,
                  action: "PURCHASE_ORDER_SUBMITTED",
                  notes: project
                    ? "PO material proyek diajukan kepada Direktur; setelah disetujui, Logistik memproses pembelian dan meneruskan bukti ke Keuangan."
                    : "PO material untuk persediaan gudang diajukan kepada Direktur; tidak terikat pada proyek tertentu.",
                },
              },
            },
          });
          await sendNotification({
            roleTarget: [UserRole.DIRECTOR, UserRole.DEPUTY_DIRECTOR],
            title: "PO Material Menunggu Persetujuan",
            message: `${generatedNumber} · ${input.title.trim()} menunggu persetujuan Direktur.`,
            actionUrl: `/apps/approvals?tab=direct-purchase&openSheet=${encodeURIComponent(ticketId)}`,
            type: NotificationType.APPROVAL,
            database: transaction,
          });
          return generatedNumber;
        }, { maxWait: 30000, timeout: 60000 }),
      ),
    );
  } catch (error) {
    if (isTicketNumberConflict(error)) {
      return actionFailure("Nomor tiket bentrok. Silakan coba kembali.");
    }
    console.error("Logistics purchase order creation failed:", error);
    return actionFailure("PO gagal dibuat. Silakan coba kembali.");
  }

  revalidatePath("/apps/logistics");
  revalidatePath("/apps/logistics/stock");
  revalidatePath("/apps/tickets");
  revalidatePath("/apps/approvals");
  return {
    success: true,
    message: `PO ${ticketNumber} berhasil diajukan kepada Direktur.`,
    ticketNumber,
  };
}

export async function saveLogisticsStockItem(input: {
  id?: string;
  sku?: string;
  name: string;
  unit: string;
  stockQuantity: string;
  minimumStock: string;
  unitPrice: string;
}): Promise<TicketActionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return actionFailure("Silakan masuk sebelum mengelola persediaan.");
  }
  if (
    session.user.role !== UserRole.LOGISTICS &&
    session.user.role !== UserRole.ADMINISTRATIONS &&
    session.user.role !== UserRole.DIRECTOR &&
    session.user.role !== UserRole.DEPUTY_DIRECTOR
  ) {
    return actionFailure("Hanya Logistik, Administrasi, atau Direktur yang dapat mengelola persediaan.");
  }
  if (
    !input ||
    typeof input !== "object" ||
    (input.sku !== undefined && typeof input.sku !== "string") ||
    typeof input.name !== "string" ||
    typeof input.unit !== "string" ||
    typeof input.stockQuantity !== "string" ||
    typeof input.minimumStock !== "string" ||
    typeof input.unitPrice !== "string" ||
    (input.id !== undefined &&
      (typeof input.id !== "string" || input.id.length === 0))
  ) {
    return actionFailure("Data barang persediaan tidak valid.");
  }

  const sku = input.sku?.trim().toUpperCase() ?? "";
  const name = input.name?.trim();
  const unit = input.unit?.trim();
  const decimalFields = [
    { value: input.stockQuantity, scale: 3, precision: 14 },
    { value: input.minimumStock, scale: 3, precision: 14 },
    { value: input.unitPrice, scale: 2, precision: 18 },
  ];
  if (
    (input.id &&
      (!sku || !/^[A-Z0-9][A-Z0-9._-]{1,63}$/.test(sku))) ||
    !name ||
    name.length > 120 ||
    !unit ||
    unit.length > 32 ||
    decimalFields.some(({ value, scale, precision }) => {
      const pattern = new RegExp(
        `^\\d{1,${precision - scale}}(?:\\.\\d{1,${scale}})?$`,
      );
      return typeof value !== "string" || !pattern.test(value);
    })
  ) {
    return actionFailure(
      "Periksa SKU, nama, satuan, stok, batas minimum, dan harga barang.",
    );
  }

  try {
    const stockQuantity = new Prisma.Decimal(input.stockQuantity);
    const minimumStock = new Prisma.Decimal(input.minimumStock);
    const unitPrice = new Prisma.Decimal(input.unitPrice);
    let reusedCatalogItem = false;
    let savedStockItem: {
      id: string;
      sku: string;
      name: string;
      unit: string;
      unitPrice: Prisma.Decimal;
    };

    if (input.id) {
      const existingItem = await prisma.stockItem.findUnique({
        where: { id: input.id },
        select: { id: true, sku: true, name: true, unit: true, unitPrice: true },
      });
      if (!existingItem) {
        return actionFailure("Barang persediaan tidak ditemukan.");
      }
      savedStockItem = await prisma.stockItem.update({
        where: { id: input.id },
        data: {
          sku,
          name,
          unit,
          stockQuantity: scaledIntegerFromDecimal(stockQuantity),
          minimumStock: scaledIntegerFromDecimal(minimumStock),
          unitPrice: scaledIntegerFromDecimal(unitPrice),
        },
        select: { id: true, sku: true, name: true, unit: true, unitPrice: true },
      }).then((item) => ({
        ...item,
        unitPrice: decimalFromScaledInteger(item.unitPrice),
      }));
    } else {
      savedStockItem = await prisma.$transaction(async (transaction) => {
        const lockKey = JSON.stringify([
          name.replace(/\s+/g, " ").toLocaleLowerCase("id-ID"),
          unit.replace(/\s+/g, " ").toLocaleLowerCase("id-ID"),
        ]);
        await acquireMongoTransactionLock(transaction, `stock-catalog:${lockKey}`);
        const matches = await transaction.stockItem.findMany({
          where: {
            name: { equals: name, mode: "insensitive" },
            unit: { equals: unit, mode: "insensitive" },
          },
          select: { id: true, sku: true, name: true, unit: true, unitPrice: true },
          take: 2,
        });
        if (matches.length > 1) {
          throw new Error(
            "Terdapat lebih dari satu barang dengan nama dan satuan ini. Pilih barang dari katalog.",
          );
        }
        if (matches[0]) {
          reusedCatalogItem = true;
          return {
            ...matches[0],
            unitPrice: decimalFromScaledInteger(matches[0].unitPrice),
          };
        }

        const generatedSku = `MAT-${randomUUID()
          .replaceAll("-", "")
          .slice(0, 8)
          .toUpperCase()}`;
        return transaction.stockItem.create({
          data: {
            sku: generatedSku,
            name,
            unit,
            stockQuantity: scaledIntegerFromDecimal(stockQuantity),
            minimumStock: scaledIntegerFromDecimal(minimumStock),
            unitPrice: scaledIntegerFromDecimal(unitPrice),
          },
          select: { id: true, sku: true, name: true, unit: true, unitPrice: true },
        }).then((item) => ({
          ...item,
          unitPrice: decimalFromScaledInteger(item.unitPrice),
        }));
      });
    }
    revalidatePath("/apps/logistics/stock");
    revalidatePath("/apps/logistics");
    return {
      success: true,
      message: input.id
        ? `Barang ${name} berhasil diperbarui.`
        : reusedCatalogItem
          ? `Barang sudah terdaftar sebagai ${savedStockItem.name} (${savedStockItem.sku}); gunakan data katalog tersebut.`
          : `Barang ${name} berhasil ditambahkan ke katalog.`,
      stockItem: {
        ...savedStockItem,
        unitPrice: savedStockItem.unitPrice.toString(),
      },
    };
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return actionFailure("SKU tersebut sudah digunakan barang lain.");
    }
    if (
      error instanceof Error &&
      error.message.startsWith("Terdapat lebih dari satu barang")
    ) {
      return actionFailure(error.message);
    }
    console.error("Logistics stock item save failed:", error);
    return actionFailure("Barang gagal disimpan. Silakan coba kembali.");
  }
}

export type DirectStockPurchaseActionResult = {
  success: boolean;
  message: string;
  purchaseNumber?: string;
};

const directPurchaseFailure = (
  message: string,
): DirectStockPurchaseActionResult => ({ success: false, message });

export async function createDirectStockPurchase(input: {
  vendorId: string;
  vendorBankAccountId?: string;
  ticketId?: string;
  items: {
    stockItemId: string;
    quantity: string;
    unitPrice: string;
    ticketItemId?: string;
  }[];
  reference?: string;
  notes?: string;
  includeTax?: boolean;
}): Promise<DirectStockPurchaseActionResult> {
  const session = await auth();
  if (
    !session?.user?.id ||
    (session.user.role !== UserRole.LOGISTICS &&
      session.user.role !== UserRole.ADMINISTRATIONS &&
      session.user.role !== UserRole.DIRECTOR &&
      session.user.role !== UserRole.DEPUTY_DIRECTOR)
  ) {
    return directPurchaseFailure(
      "Hanya Logistik, Administrasi, atau Direktur yang dapat mencatat pembelian stok.",
    );
  }
  if (
    !input ||
    typeof input.vendorId !== "string" ||
    !input.vendorId.trim() ||
    (input.vendorBankAccountId !== undefined &&
      (typeof input.vendorBankAccountId !== "string" ||
        !input.vendorBankAccountId.trim() ||
        input.vendorBankAccountId.length > 64)) ||
    (input.ticketId !== undefined &&
      (typeof input.ticketId !== "string" ||
        !input.ticketId.trim() ||
        input.ticketId.length > 64)) ||
    !Array.isArray(input.items) ||
    input.items.length === 0 ||
    input.items.length > 50 ||
    (input.reference !== undefined &&
      (typeof input.reference !== "string" || input.reference.length > 120)) ||
    (input.notes !== undefined &&
      (typeof input.notes !== "string" || input.notes.length > 2000)) ||
    (input.includeTax !== undefined && typeof input.includeTax !== "boolean") ||
    input.items.some(
      (item) =>
        !item ||
        typeof item.stockItemId !== "string" ||
        !item.stockItemId.trim() ||
        (item.ticketItemId !== undefined &&
          !isBoundedText(item.ticketItemId, 64)),
    )
  ) {
    return directPurchaseFailure("Data pembelian stok langsung tidak valid.");
  }

  const parsedItems = input.items.map((item) => {
    const rawQty = (item.quantity ?? "").toString().trim().replace(",", ".");
    const rawPrice = (item.unitPrice ?? "")
      .toString()
      .trim()
      .replace(/[^0-9.,]/g, "")
      .replace(/\.(?=.*\.)/g, "")
      .replace(",", ".");
    return {
      ...item,
      quantity: rawQty,
      unitPrice: rawPrice,
    };
  });

  if (
    parsedItems.some((item) => {
      try {
        const q = new Prisma.Decimal(item.quantity);
        const p = new Prisma.Decimal(item.unitPrice);
        return q.lte(0) || p.lte(0) || !Number.isFinite(q.toNumber()) || !Number.isFinite(p.toNumber());
      } catch {
        return true;
      }
    })
  ) {
    return directPurchaseFailure(
      "Jumlah dan harga satuan harus berupa angka lebih dari nol.",
    );
  }

  try {
    const purchaseNumber = await prisma.$transaction(async (transaction) => {
      if (input.ticketId) {
        await lockTicketFulfillment(transaction, input.ticketId);
      }
      const vendor = await transaction.vendor.findFirst({
        where: { id: input.vendorId, isApproved: true },
        select: {
          id: true,
          name: true,
          bankName: true,
          bankAccount: true,
          bankHolder: true,
          bankAccounts: {
            select: {
              id: true,
              bankName: true,
              bankAccount: true,
              bankHolder: true,
              isPrimary: true,
            },
          },
        },
      });
      if (!vendor) {
        throw new Error("Vendor tidak ditemukan atau belum disetujui.");
      }
      const vendorBankAccount = resolveVendorBankAccount(
        vendor.bankAccounts,
        vendor,
        input.vendorBankAccountId,
      );
      if (input.vendorBankAccountId && !vendorBankAccount) {
        throw new Error("Rekening yang dipilih tidak terdaftar pada vendor ini.");
      }

      const ticket = input.ticketId
        ? await transaction.ticket.findFirst({
            where: {
              id: input.ticketId,
              type: TicketType.MATERIAL,
              status: {
                in: [
                  TicketStatus.APPROVED_DIR,
                  TicketStatus.PROCESSED_LOGISTIC,
                  TicketStatus.PROCESSED_FINANCE,
                  TicketStatus.WAITING_FINANCE_PAYMENT,
                  TicketStatus.ASSIGNED_TO_MOVER,
                  TicketStatus.IN_TRANSIT,
                ],
              },
            },
            select: {
              id: true,
              ticketNumber: true,
              items: {
                select: {
                  id: true,
                  itemName: true,
                  quantity: true,
                  unit: true,
                  stockItemId: true,
                  estimatedCost: true,
                  categoryHint: true,
                  status: true,
                  poItemId: true,
                  doItemId: true,
                },
              },
            },
          })
        : null;
      if (input.ticketId && !ticket) {
        throw new Error(
          "Tiket material harus berada di antrean aktif Logistik dan belum selesai untuk pembelian langsung."
        );
      }

      const stockItems = await transaction.stockItem.findMany({
        where: { id: { in: input.items.map((item) => item.stockItemId) } },
        select: { id: true, name: true, unit: true },
      });
      if (stockItems.length !== new Set(parsedItems.map((item) => item.stockItemId)).size) {
        throw new Error("Satu atau lebih barang katalog tidak ditemukan.");
      }
      const stockItemById = new Map(stockItems.map((item) => [item.id, item]));
      const items = parsedItems.map((item) => {
        const stockItem = stockItemById.get(item.stockItemId);
        if (!stockItem) throw new Error("Barang persediaan tidak ditemukan.");
        const quantity = new Prisma.Decimal(item.quantity);
        const unitPrice = new Prisma.Decimal(item.unitPrice);
        return {
          stockItem,
          itemName: stockItem.name,
          unit: stockItem.unit,
          quantity,
          unitPrice,
          totalPrice: quantity.mul(unitPrice).toDecimalPlaces(2),
        };
      });
      const ticketItemUpdates: {
        ticketItemId: string;
        stockItemId: string;
        unitPriceScaled: bigint;
        shouldUpdateStockItemId: boolean;
        shouldSnapshotEstimatedCost: boolean;
      }[] = [];
      if (ticket) {
        const selectedTicketItemIds = parsedItems
          .map((item) => item.ticketItemId)
          .filter((id): id is string => Boolean(id));
        if (new Set(selectedTicketItemIds).size !== selectedTicketItemIds.length) {
          throw new Error("Item tiket yang sama tidak boleh dimasukkan lebih dari sekali.");
        }
        const ticketItemsById = new Map(
          ticket.items.map((item) => [item.id, item]),
        );
        const activePurchases = await transaction.directStockPurchase.findMany({
          where: {
            ticketId: ticket.id,
            status: DirectStockPurchaseStatus.PENDING_RECEIPT,
          },
          select: {
            purchaseNumber: true,
            items: { select: { stockItemId: true, itemName: true, unit: true } },
          },
        });
        const activePurchaseByItem = new Map<string, string>();
        const activePurchaseByStockItemId = new Map<string, string>();
        for (const purchase of activePurchases) {
          for (const item of purchase.items) {
            activePurchaseByStockItemId.set(
              item.stockItemId,
              purchase.purchaseNumber,
            );
            activePurchaseByItem.set(
              ticketStockItemKey(item.itemName, item.unit),
              purchase.purchaseNumber,
            );
          }
        }
        for (const [index, item] of items.entries()) {
          const inputItem = parsedItems[index];
          const key = ticketStockItemKey(item.itemName, item.unit);
          const matchingTicketItems = ticket.items.filter(
            (ticketItem) =>
              (ticketItem.stockItemId
                ? ticketItem.stockItemId === item.stockItem.id
                : ticketStockItemKey(ticketItem.itemName, ticketItem.unit) ===
                  key),
          );
          const linkedTicketItem = inputItem.ticketItemId
            ? ticketItemsById.get(inputItem.ticketItemId)
            : matchingTicketItems.filter(
                (ticketItem) =>
                  ticketItem.status === FulfillmentStatus.PENDING &&
                  new Prisma.Decimal(inputItem.quantity).lte(
                    ticketItem.quantity,
                  ),
              )[0];
          const linkedItemActivePurchase = linkedTicketItem
            ? (linkedTicketItem.stockItemId
                ? activePurchaseByStockItemId.get(linkedTicketItem.stockItemId)
                : undefined) ??
              activePurchaseByItem.get(
                ticketStockItemKey(
                  linkedTicketItem.itemName,
                  linkedTicketItem.unit,
                ),
              )
            : undefined;
          const activePurchaseNumber =
            activePurchaseByStockItemId.get(item.stockItem.id) ??
            activePurchaseByItem.get(key) ??
            linkedItemActivePurchase;
          if (activePurchaseNumber) {
            throw new Error(
              `Item tiket ${item.itemName} (${item.unit}) masih ada dalam pesanan ${activePurchaseNumber}. Selesaikan pesanan tersebut sebelum memesan ulang.`,
            );
          }
          if (linkedTicketItem?.categoryHint === TicketCategoryHint.CONTRACT) {
            throw new Error(
              `Item ${item.itemName} berasal dari Kontrak Material Alam dan tidak dibeli melalui pembelian toko.`,
            );
          }
          if (
            !linkedTicketItem ||
            linkedTicketItem.status !== FulfillmentStatus.PENDING ||
            Boolean(linkedTicketItem.poItemId) ||
            Boolean(linkedTicketItem.doItemId) ||
            (!inputItem.ticketItemId &&
              (linkedTicketItem.stockItemId
                ? linkedTicketItem.stockItemId !== item.stockItem.id
                : ticketStockItemKey(
                    linkedTicketItem.itemName,
                    linkedTicketItem.unit,
                  ) !== key)) ||
            new Prisma.Decimal(inputItem.quantity).gt(linkedTicketItem.quantity)
          ) {
            throw new Error(
              `Item tiket ${item.itemName} (${item.unit}) tidak sesuai dengan item tiket yang masih menunggu pemenuhan.`,
            );
          }
          if (
            matchingTicketItems.some(
              (ticketItem) =>
                ticketItem.status === FulfillmentStatus.PROCESSED_TO_PO,
            )
          ) {
            throw new Error(
              `Item tiket ${item.itemName} (${item.unit}) sudah tercakup dalam PO aktif untuk tiket ini.`,
            );
          }

          const zeroScaled = BigInt(0);
          const unitPriceScaled = scaledIntegerFromDecimal(item.unitPrice);
          ticketItemUpdates.push({
            ticketItemId: linkedTicketItem.id,
            stockItemId: item.stockItem.id,
            unitPriceScaled,
            shouldUpdateStockItemId:
              linkedTicketItem.stockItemId !== item.stockItem.id,
            shouldSnapshotEstimatedCost:
              (linkedTicketItem.estimatedCost === null ||
                linkedTicketItem.estimatedCost <= zeroScaled) &&
              unitPriceScaled > zeroScaled,
          });
        }
      } else if (input.items.some((item) => item.ticketItemId)) {
        throw new Error("Item tiket hanya dapat digunakan jika tiket dipilih.");
      }
      const subtotal = items.reduce(
        (total, item) => total.plus(item.totalPrice),
        new Prisma.Decimal(0),
      );
      const totalAmount = input.includeTax
        ? subtotal.mul(1.11).toDecimalPlaces(2)
        : subtotal;
      const number = await nextDocumentNumber(transaction, "STOCK");
      const hasBankDetails = Boolean(vendorBankAccount);

      const createdPurchase = await transaction.directStockPurchase.create({
        data: {
          purchaseNumber: number,
          vendorId: vendor.id,
          ticketId: ticket?.id ?? null,
          vendorName: vendor.name,
          paymentMethod: hasBankDetails
            ? POPaymentMethod.TRANSFER
            : POPaymentMethod.CASH,
          paymentBankName: hasBankDetails ? vendorBankAccount?.bankName : null,
          paymentAccountNumber: hasBankDetails
            ? vendorBankAccount?.bankAccount
            : null,
          paymentAccountName: hasBankDetails
            ? vendorBankAccount?.bankHolder
            : null,
          paymentTerms: "Pembelian langsung tanpa PO",
          includeTax: input.includeTax ?? false,
          totalAmount: scaledIntegerFromDecimal(totalAmount),
          reference: input.reference?.trim() || null,
          notes: input.notes?.trim() || null,
          createdById: session.user.id,
          items: {
            create: items.map((item) => ({
              stockItem: { connect: { id: item.stockItem.id } },
              itemName: item.itemName,
              unit: item.unit,
              quantity: scaledIntegerFromDecimal(item.quantity),
              unitPrice: scaledIntegerFromDecimal(item.unitPrice),
              totalPrice: scaledIntegerFromDecimal(item.totalPrice),
            })),
          },
        },
        select: { id: true },
      });
      if (ticket) {
        for (const itemUpdate of ticketItemUpdates) {
          if (
            itemUpdate.shouldUpdateStockItemId ||
            itemUpdate.shouldSnapshotEstimatedCost
          ) {
            await transaction.ticketItem.update({
              where: { id: itemUpdate.ticketItemId },
              data: {
                ...(itemUpdate.shouldUpdateStockItemId
                  ? { stockItemId: itemUpdate.stockItemId }
                  : {}),
                ...(itemUpdate.shouldSnapshotEstimatedCost
                  ? { estimatedCost: itemUpdate.unitPriceScaled }
                  : {}),
              },
            });
          }
        }
        await transaction.ticketAuditLog.create({
          data: {
            ticketId: ticket.id,
            userId: session.user.id,
            action: "LOGISTICS_DIRECT_PURCHASE_CREATED",
            notes: `Pembelian langsung ${number} ditautkan ke permintaan ini.`,
          },
        });
      }
      await sendNotification({
        roleTarget: [UserRole.DIRECTOR, UserRole.DEPUTY_DIRECTOR],
        title: "Pembelian Langsung Menunggu Persetujuan",
        message: `Pembelian ${number} dari ${vendor.name} memerlukan persetujuan dana eksekutif.`,
        actionUrl: `/apps/approvals?tab=direct-purchase&openSheet=${encodeURIComponent(createdPurchase.id)}`,
        type: NotificationType.APPROVAL,
        database: transaction,
      });
      return number;
    });

    revalidatePath("/apps/logistics/stock");
    revalidatePath("/apps/logistics");
    revalidatePath("/apps/tickets");
    revalidatePath("/apps/approvals");
    revalidatePath("/apps/finance");
    return {
      success: true,
      message: `Pembelian ${purchaseNumber} tercatat dan menunggu persetujuan Direktur. Stok belum berubah.`,
      purchaseNumber,
    };
  } catch (error) {
    console.error("Direct stock purchase creation failed:", error);
    return directPurchaseFailure(
      error instanceof Error
        ? error.message
        : "Pembelian stok gagal dicatat. Periksa data lalu coba kembali.",
    );
  }
}

export async function approveDirectStockPurchaseByDirector(
  purchaseId: string,
): Promise<DirectStockPurchaseActionResult> {
  const session = await auth();
  if (
    !session?.user?.id ||
    (session.user.role !== UserRole.DIRECTOR &&
      session.user.role !== UserRole.DEPUTY_DIRECTOR)
  ) {
    return directPurchaseFailure(
      "Hanya Direktur atau Wakil Direktur yang dapat menyetujui pembelian langsung.",
    );
  }
  if (typeof purchaseId !== "string" || !purchaseId.trim()) {
    return directPurchaseFailure("Data pembelian tidak valid.");
  }

  try {
    await prisma.$transaction(async (transaction) => {
      const purchase = await transaction.directStockPurchase.findUnique({
        where: { id: purchaseId },
        select: {
          id: true,
          purchaseNumber: true,
          isApprovedByDirector: true,
          ticketId: true,
        },
      });
      if (!purchase) throw new Error("Pembelian langsung tidak ditemukan.");
      if (purchase.isApprovedByDirector) {
        throw new Error("Pembelian ini sudah disetujui Direktur.");
      }
      const approval = await transaction.directStockPurchase.updateMany({
        where: { id: purchase.id, isApprovedByDirector: false },
        data: {
          isApprovedByDirector: true,
          approvedById: session.user.id,
          approvedAt: new Date(),
        },
      });
      if (approval.count !== 1) {
        throw new Error("Pembelian ini sudah disetujui Direktur.");
      }
      if (purchase.ticketId) {
        await transaction.ticketAuditLog.create({
          data: {
            ticketId: purchase.ticketId,
            userId: session.user.id,
            action: "DIRECT_PURCHASE_APPROVED",
            notes: `Pembelian langsung ${purchase.purchaseNumber} disetujui Direktur dan menunggu lampiran invoice/bon dari Logistik.`,
          },
        });
      }
      await sendNotification({
        roleTarget: UserRole.LOGISTICS,
        title: "Lampirkan Invoice / Bon Pembelian",
        message: `Pembelian ${purchase.purchaseNumber} disetujui Direktur. Lampirkan invoice/bon agar Keuangan dapat memproses pembayaran.`,
        actionUrl: "/apps/logistics?tab=stock",
        type: NotificationType.APPROVAL,
        database: transaction,
      });
    });
  } catch (error) {
    console.error("Direct stock purchase approval failed:", error);
    return directPurchaseFailure(
      error instanceof Error &&
        (error.message === "Pembelian langsung tidak ditemukan." ||
          error.message === "Pembelian ini sudah disetujui Direktur.")
        ? error.message
        : "Persetujuan pembelian gagal disimpan. Coba kembali.",
    );
  }

  revalidatePath("/apps/approvals");
  revalidatePath("/apps/finance");
  revalidatePath("/apps/logistics");
  revalidatePath("/apps/logistics/stock");
  revalidatePath("/apps/tickets");
  return {
    success: true,
    message: "Pembelian langsung disetujui. Logistik perlu melampirkan invoice/bon sebelum pembayaran.",
  };
}

export async function submitDirectStockPurchaseInvoice(
  formData: FormData,
): Promise<DirectStockPurchaseActionResult> {
  const purchaseId = formData.get("purchaseId");
  const documentPhoto = formData.get("invoicePhoto");
  const rawDocKind = formData.get("docKind") ?? formData.get("proofDocType");
  const docKindInput = typeof rawDocKind === "string" ? rawDocKind.trim() : "";
  const session = await auth();
  if (!session?.user?.id || !canOperateLogisticsActions(session.user.role)) {
    return directPurchaseFailure(
      "Hanya Logistik, pimpinan berwenang, atau Administrasi yang dapat melampirkan invoice/bon.",
    );
  }
  if (
    typeof purchaseId !== "string" ||
    !purchaseId.trim() ||
    !(documentPhoto instanceof File) ||
    documentPhoto.size < 1
  ) {
    return directPurchaseFailure(
      "File invoice/bon tidak valid. Pilih berkas PDF, JPG, PNG, atau WEBP.",
    );
  }
  const normalizedFile = normalizeFinancePaymentProofFile(documentPhoto);
  if (!normalizedFile) {
    return directPurchaseFailure(
      "Format invoice/bon harus PDF, JPG, PNG, atau WEBP maksimal 5 MB.",
    );
  }

  let uploadedPhotoUrl: string | null = null;
  let invoiceAttached = false;
  try {
    const purchaseBeforeUpload = await prisma.directStockPurchase.findUnique({
      where: { id: purchaseId },
      select: {
        isApprovedByDirector: true,
        status: true,
        vendorInvoiceUrl: true,
        ticketId: true,
        ticket: { select: { projectId: true } },
      },
    });
    if (!purchaseBeforeUpload) {
      throw new Error("Pembelian langsung tidak ditemukan.");
    }
    if (!purchaseBeforeUpload.isApprovedByDirector) {
      throw new Error(
        "Pembelian harus disetujui Direktur sebelum invoice/bon dilampirkan.",
      );
    }
    if (purchaseBeforeUpload.status !== DirectStockPurchaseStatus.PENDING_RECEIPT) {
      throw new Error(
        "Pembelian sudah diterima dan tidak dapat dilampiri invoice/bon.",
      );
    }
    if (purchaseBeforeUpload.vendorInvoiceUrl) {
      throw new Error("Invoice/bon pembelian ini sudah dilampirkan.");
    }

    const invoiceContext: AssetUploadContext = {
      projectId: purchaseBeforeUpload.ticket?.projectId ?? null,
      kind: normalizeFinanceAssetKind(docKindInput, "INV"),
      docType: "DIRECT_PURCHASE_INVOICE",
      entityType: "DirectStockPurchase",
      entityId: purchaseId,
      ticketId: purchaseBeforeUpload.ticketId ?? null,
      uploadedById: session.user.id,
    };
    let documentUrl = "";
    if (normalizedFile.type === "application/pdf") {
      const extension = normalizedFile.name.split(".").at(-1)?.toLowerCase();
      const pdfFile =
        extension === "pdf"
          ? normalizedFile
          : new File(
              [normalizedFile],
              `${normalizedFile.name || "invoice"}.pdf`,
              {
                type: "application/pdf",
                lastModified: normalizedFile.lastModified,
              },
            );
      documentUrl = await uploadCloudinaryRawFile(
        pdfFile,
        PURCHASE_ORDER_INVOICE_CLOUDINARY_FOLDER,
        ["pdf"],
        5 * 1024 * 1024,
        invoiceContext,
      );
    } else {
      documentUrl = (
        await uploadCloudinaryPhoto(
          normalizedFile,
          PURCHASE_ORDER_INVOICE_CLOUDINARY_FOLDER,
          5 * 1024 * 1024,
          invoiceContext,
        )
      ).secureUrl;
    }
    uploadedPhotoUrl = documentUrl;
    if (!isPurchaseOrderInvoiceUrl(documentUrl)) {
      throw new Error("URL invoice/bon yang diunggah tidak valid.");
    }

    await prisma.$transaction(async (transaction) => {
      const purchase = await transaction.directStockPurchase.findUnique({
        where: { id: purchaseId },
        select: {
          id: true,
          purchaseNumber: true,
          isApprovedByDirector: true,
          status: true,
          vendorInvoiceUrl: true,
        },
      });
      if (!purchase) throw new Error("Pembelian langsung tidak ditemukan.");
      if (!purchase.isApprovedByDirector) {
        throw new Error("Pembelian harus disetujui Direktur sebelum invoice/bon dilampirkan.");
      }
      if (purchase.status !== DirectStockPurchaseStatus.PENDING_RECEIPT) {
        throw new Error(
          "Pembelian sudah diterima dan tidak dapat dilampiri invoice/bon.",
        );
      }
      if (purchase.vendorInvoiceUrl) {
        throw new Error("Invoice/bon pembelian ini sudah dilampirkan.");
      }

      const updated = await transaction.directStockPurchase.updateMany({
        where: {
          id: purchase.id,
          isApprovedByDirector: true,
          status: DirectStockPurchaseStatus.PENDING_RECEIPT,
          OR: [
            { vendorInvoiceUrl: null },
            { vendorInvoiceUrl: { isSet: false } },
            { vendorInvoiceUrl: "" },
          ],
        },
        data: {
          vendorInvoiceUrl: documentUrl,
          vendorInvoiceUploadedById: session.user.id,
          vendorInvoiceUploadedAt: new Date(),
        },
      });
      if (updated.count !== 1) {
        throw new Error("Status pembelian berubah. Muat ulang sebelum mengunggah invoice/bon.");
      }
      await sendNotification({
        roleTarget: UserRole.FINANCE,
        title: "Invoice / Bon Pembelian Siap Dibayar",
        message: `Logistik telah melampirkan invoice/bon untuk pembelian ${purchase.purchaseNumber}.`,
        actionUrl: `/apps/finance?tab=payments&openSheet=${encodeURIComponent(purchase.id)}`,
        type: NotificationType.APPROVAL,
        database: transaction,
      });
    });
    invoiceAttached = true;
  } catch (error) {
    console.error("Direct stock purchase invoice submission failed:", error);
    if (uploadedPhotoUrl && !invoiceAttached) {
      try {
        await removeDirectPurchaseInvoiceAsset(uploadedPhotoUrl);
      } catch (cleanupError) {
        console.error(
          "Failed to clean up unattached direct stock purchase invoice:",
          cleanupError,
        );
      }
    }
    return directPurchaseFailure(
      error instanceof CloudinaryPhotoValidationError ||
        error instanceof CloudinaryRawFileValidationError ||
        error instanceof CloudinaryConfigurationError ||
        (error instanceof Error &&
          (error.message === "Pembelian langsung tidak ditemukan." ||
            error.message === "Invoice/bon pembelian ini sudah dilampirkan." ||
            error.message ===
            "Pembelian sudah diterima dan tidak dapat dilampiri invoice/bon." ||
          error.message ===
            "Pembelian harus disetujui Direktur sebelum invoice/bon dilampirkan." ||
          error.message.startsWith("Status pembelian berubah.")))
        ? error.message
        : "Invoice/bon gagal dilampirkan. Muat ulang dan coba kembali.",
    );
  }

  revalidatePath("/apps/logistics");
  revalidatePath("/apps/logistics/stock");
  revalidatePath("/apps/finance");
  revalidatePath("/apps/tickets");
  return {
    success: true,
    message: "Invoice/bon berhasil dilampirkan dan dikirim ke antrean Keuangan.",
  };
}

async function removeDirectPurchaseInvoiceAsset(url: string): Promise<void> {
  const normalizedPath = url.split(/[?#]/, 1)[0].toLowerCase();
  if (url.includes("/raw/upload/") || normalizedPath.endsWith(".pdf")) {
    await removeCloudinaryRawFile(url);
    return;
  }
  await removeCloudinaryPhoto(url);
}

async function isInvoiceAssetReferencedInDb(url: string): Promise<boolean> {
  try {
    const counts = await Promise.all([
      prisma.purchaseOrder.count({
        where: { OR: [{ vendorInvoiceUrl: url }, { paymentReceiptUrl: url }] },
      }),
      prisma.invoice.count({ where: { documentUrl: url } }),
      prisma.ticket.count({
        where: {
          OR: [
            { purchaseReceiptUrl: url },
            { transferReceiptUrl: url },
            { deliveryReceiptUrl: url },
            { deliveryOrderReceiptUrl: url },
            { attachmentUrl: url },
            { paymentProofUrl: url },
            { receiptUrls: { has: url } },
          ],
        },
      }),
      prisma.directStockPurchase.count({
        where: {
          OR: [
            { vendorInvoiceUrl: url },
            { arrivalPhotoUrl: url },
            { receivedPhotos: { has: url } },
          ],
        },
      }),
      prisma.paymentTransaction.count({
        where: {
          OR: [
            { proofOfTransferUrl: url },
            { additionalProofUrls: { has: url } },
          ],
        },
      }),
      prisma.cashflow.count({ where: { proofUrl: url } }),
      prisma.officeExpense.count({ where: { proofUrls: { has: url } } }),
      prisma.orderConfirmation.count({ where: { proofOfTransferUrl: url } }),
      prisma.vendorInvoicePayment.count({ where: { proofOfTransferUrl: url } }),
      prisma.equipmentRental.count({ where: { proofOfPaymentUrl: url } }),
      prisma.materialDelivery.count({ where: { proofUrl: url } }),
      prisma.vehicleFuelRequest.count({
        where: {
          OR: [
            { transferProofUrl: url },
            { beforeFillingPhotoUrl: url },
            { afterFillingPhotoUrl: url },
            { receiptPhotoUrl: url },
          ],
        },
      }),
      prisma.subkonTermyn.count({ where: { paymentProofUrl: url } }),
      prisma.subkonContract.count({ where: { retentionReleaseProofUrl: url } }),
      prisma.deliveryOrder.count({
        where: {
          OR: [
            { deliveryReceiptUrl: url },
            { arrivalPhotoUrl: url },
            { receiptPhotos: { some: { url } } },
          ],
        },
      }),
    ]);
    return counts.some((count) => count > 0);
  } catch (error) {
    console.error("Checking remaining direct purchase invoice DB references failed:", error);
    return true;
  }
}

export async function replaceDirectStockPurchaseInvoice(
  formData: FormData,
): Promise<DirectStockPurchaseActionResult> {
  const session = await auth();
  if (
    !session?.user?.id ||
    (!canOperateLogisticsActions(session.user.role) &&
      !canOperateFinanceActions(session.user.role))
  ) {
    return directPurchaseFailure(
      "Hanya Logistik, Keuangan, Administrasi, atau Direksi yang dapat mengganti invoice/bon pembelian.",
    );
  }
  if (!(formData instanceof FormData)) {
    return directPurchaseFailure("Permintaan penggantian invoice/bon tidak valid.");
  }

  const rawPurchaseId = formData.get("purchaseId");
  const rawFile = formData.get("invoicePhoto") ?? formData.get("file");
  const rawDocKind = formData.get("docKind") ?? formData.get("proofDocType");
  const docKindInput = typeof rawDocKind === "string" ? rawDocKind.trim() : "";
  if (
    typeof rawPurchaseId !== "string" ||
    !rawPurchaseId.trim() ||
    !(rawFile instanceof File) ||
    rawFile.size < 1 ||
    rawFile.size > 5 * 1024 * 1024
  ) {
    return directPurchaseFailure(
      "File invoice/bon tidak valid. Pilih berkas PDF, JPG, PNG, atau WEBP maksimal 5 MB.",
    );
  }
  const purchaseId = rawPurchaseId.trim();
  const normalizedFile = normalizeFinancePaymentProofFile(rawFile);
  if (!normalizedFile) {
    return directPurchaseFailure(
      "Format invoice/bon harus PDF, JPG, PNG, atau WEBP maksimal 5 MB.",
    );
  }

  let uploadedDocumentUrl: string | null = null;
  let invoiceReplaced = false;
  let oldInvoiceUrlToCheck: string | null = null;
  let updatedPurchaseNumber: string | undefined;

  try {
    const purchaseBeforeUpload = await prisma.directStockPurchase.findUnique({
      where: { id: purchaseId },
      select: {
        isApprovedByDirector: true,
        vendorInvoiceUrl: true,
        ticketId: true,
        ticket: { select: { projectId: true } },
      },
    });
    if (!purchaseBeforeUpload) {
      throw new Error("Pembelian langsung tidak ditemukan.");
    }
    if (!purchaseBeforeUpload.isApprovedByDirector) {
      throw new Error(
        "Pembelian harus disetujui Direktur sebelum invoice/bon dapat diganti.",
      );
    }
    if (!purchaseBeforeUpload.vendorInvoiceUrl?.trim()) {
      throw new Error("Pembelian ini belum memiliki invoice/bon untuk diganti.");
    }

    const replaceInvoiceContext: AssetUploadContext = {
      projectId: purchaseBeforeUpload.ticket?.projectId ?? null,
      kind: normalizeFinanceAssetKind(docKindInput, "INV"),
      docType: "DIRECT_PURCHASE_INVOICE",
      entityType: "DirectStockPurchase",
      entityId: purchaseId,
      ticketId: purchaseBeforeUpload.ticketId ?? null,
      uploadedById: session.user.id,
    };
    let documentUrl = "";
    if (normalizedFile.type === "application/pdf") {
      const extension = normalizedFile.name.split(".").at(-1)?.toLowerCase();
      const pdfFile =
        extension === "pdf"
          ? normalizedFile
          : new File(
              [normalizedFile],
              `${normalizedFile.name || "invoice"}.pdf`,
              {
                type: "application/pdf",
                lastModified: normalizedFile.lastModified,
              },
            );
      documentUrl = await uploadCloudinaryRawFile(
        pdfFile,
        PURCHASE_ORDER_INVOICE_CLOUDINARY_FOLDER,
        ["pdf"],
        5 * 1024 * 1024,
        replaceInvoiceContext,
      );
    } else {
      documentUrl = (
        await uploadCloudinaryPhoto(
          normalizedFile,
          PURCHASE_ORDER_INVOICE_CLOUDINARY_FOLDER,
          5 * 1024 * 1024,
          replaceInvoiceContext,
        )
      ).secureUrl;
    }
    uploadedDocumentUrl = documentUrl;
    if (!isPurchaseOrderInvoiceUrl(documentUrl)) {
      throw new Error("URL invoice/bon yang diunggah tidak valid.");
    }

    const txResult = await prisma.$transaction(async (transaction) => {
      const purchase = await transaction.directStockPurchase.findUnique({
        where: { id: purchaseId },
        select: {
          id: true,
          purchaseNumber: true,
          isApprovedByDirector: true,
          vendorInvoiceUrl: true,
          ticketId: true,
          ticket: {
            select: {
              id: true,
              purchaseReceiptUrl: true,
            },
          },
        },
      });
      if (!purchase) throw new Error("Pembelian langsung tidak ditemukan.");
      if (!purchase.isApprovedByDirector) {
        throw new Error(
          "Pembelian harus disetujui Direktur sebelum invoice/bon dapat diganti.",
        );
      }
      const previousInvoiceUrl = purchase.vendorInvoiceUrl?.trim() ?? "";
      if (!previousInvoiceUrl) {
        throw new Error("Pembelian ini belum memiliki invoice/bon untuk diganti.");
      }

      const updated = await transaction.directStockPurchase.updateMany({
        where: {
          id: purchase.id,
          isApprovedByDirector: true,
          vendorInvoiceUrl: purchase.vendorInvoiceUrl,
        },
        data: {
          vendorInvoiceUrl: documentUrl,
          vendorInvoiceUploadedById: session.user.id,
          vendorInvoiceUploadedAt: new Date(),
        },
      });
      if (updated.count !== 1) {
        throw new Error(
          "Status pembelian berubah. Muat ulang sebelum mengganti invoice/bon.",
        );
      }

      if (purchase.ticketId && purchase.ticket) {
        if (purchase.ticket.purchaseReceiptUrl?.trim() === previousInvoiceUrl) {
          await transaction.ticket.update({
            where: { id: purchase.ticket.id },
            data: { purchaseReceiptUrl: documentUrl },
          });
        }
        await transaction.ticketAuditLog.create({
          data: {
            id: randomUUID(),
            ticketId: purchase.ticket.id,
            userId: session.user.id,
            action: "LOGISTICS_DIRECT_PURCHASE_INVOICE_REPLACED",
            notes: `Berkas invoice/bon pembelian langsung ${purchase.purchaseNumber} diperbarui.`,
          },
        });
      }

      return {
        purchaseNumber: purchase.purchaseNumber,
        previousInvoiceUrl,
      };
    });

    invoiceReplaced = true;
    updatedPurchaseNumber = txResult.purchaseNumber;
    oldInvoiceUrlToCheck = txResult.previousInvoiceUrl;
  } catch (error) {
    console.error("Direct stock purchase invoice replacement failed:", error);
    if (uploadedDocumentUrl && !invoiceReplaced) {
      try {
        await removeDirectPurchaseInvoiceAsset(uploadedDocumentUrl);
      } catch (cleanupError) {
        console.error(
          "Failed to clean up unattached replacement direct purchase invoice:",
          cleanupError,
        );
      }
    }
    return directPurchaseFailure(
      error instanceof CloudinaryPhotoValidationError ||
        error instanceof CloudinaryRawFileValidationError ||
        error instanceof CloudinaryConfigurationError ||
        (error instanceof Error &&
          (error.message === "Pembelian langsung tidak ditemukan." ||
            error.message === "Pembelian ini belum memiliki invoice/bon untuk diganti." ||
            error.message ===
              "Pembelian harus disetujui Direktur sebelum invoice/bon dapat diganti." ||
            error.message.startsWith("Status pembelian berubah.") ||
            error.message === "URL invoice/bon yang diunggah tidak valid."))
        ? error.message
        : "Invoice/bon gagal diperbarui. Muat ulang dan coba kembali.",
    );
  }

  if (
    oldInvoiceUrlToCheck &&
    oldInvoiceUrlToCheck !== uploadedDocumentUrl &&
    isPurchaseOrderInvoiceUrl(oldInvoiceUrlToCheck)
  ) {
    const stillReferenced = await isInvoiceAssetReferencedInDb(oldInvoiceUrlToCheck);
    if (!stillReferenced) {
      try {
        await removeDirectPurchaseInvoiceAsset(oldInvoiceUrlToCheck);
      } catch (cleanupError) {
        console.error(
          "Failed to remove unreferenced old direct purchase invoice:",
          cleanupError,
        );
      }
    }
  }

  revalidatePath("/apps/logistics");
  revalidatePath("/apps/logistics/stock");
  revalidatePath("/apps/finance");
  revalidatePath("/apps/tickets");
  return {
    success: true,
    message: `Invoice/bon pembelian ${updatedPurchaseNumber ?? ""} berhasil diperbarui.`,
    purchaseNumber: updatedPurchaseNumber,
  };
}

export async function receiveDirectStockPurchase(
  formData: FormData,
): Promise<DirectStockPurchaseActionResult> {
  const session = await auth();
  if (!session?.user?.id || !canOperateLogisticsActions(session.user.role)) {
    return directPurchaseFailure(
      "Hanya Logistik, pimpinan berwenang, atau Administrasi yang dapat menerima pembelian stok.",
    );
  }

  const purchaseId = formData.get("purchaseId");
  const submittedPhotos = formData.getAll("receivedPhotos");
  const receivedPhotoFiles = submittedPhotos.filter(
    (photo): photo is File => photo instanceof File,
  );
  if (
    typeof purchaseId !== "string" ||
    !purchaseId.trim() ||
    receivedPhotoFiles.length !== submittedPhotos.length ||
    receivedPhotoFiles.length < 1 ||
    receivedPhotoFiles.length > MAX_DIRECT_STOCK_PURCHASE_RECEIPT_PHOTOS
  ) {
    return directPurchaseFailure(
      `Pilih pembelian dan lampirkan 1 sampai ${MAX_DIRECT_STOCK_PURCHASE_RECEIPT_PHOTOS} foto bukti penerimaan.`,
    );
  }

  const receivedPhotos: string[] = [];
  let receiptRecorded = false;
  try {
    const purchase = await prisma.directStockPurchase.findUnique({
      where: { id: purchaseId },
      select: {
        isApprovedByDirector: true,
        status: true,
        ticketId: true,
        ticket: { select: { projectId: true } },
      },
    });
    if (!purchase) {
      return directPurchaseFailure("Pembelian langsung tidak ditemukan.");
    }
    if (!purchase.isApprovedByDirector) {
      return directPurchaseFailure(
        "Pembelian langsung harus disetujui Direktur sebelum diterima.",
      );
    }
    if (purchase.status !== DirectStockPurchaseStatus.PENDING_RECEIPT) {
      return directPurchaseFailure(
        "Pembelian tidak ditemukan atau sudah pernah diterima.",
      );
    }

    const financeProof = await prisma.paymentTransaction.findFirst({
      where: {
        directStockPurchaseId: purchaseId,
        status: PaymentStatus.PAID,
        proofOfTransferUrl: { not: null },
      },
      select: { id: true },
    });
    if (!financeProof) {
      return directPurchaseFailure(
        "Bukti pembayaran dari Keuangan wajib diunggah sebelum penerimaan.",
      );
    }

    for (const photo of receivedPhotoFiles) {
      receivedPhotos.push(
        await saveDirectStockPurchasePhoto(photo, {
          projectId: purchase.ticket?.projectId ?? null,
          kind: "BLJ",
          docType: "DIRECT_PURCHASE_RECEIPT",
          entityType: "DirectStockPurchase",
          entityId: purchaseId,
          ticketId: purchase.ticketId ?? null,
          uploadedById: session.user.id,
        }),
      );
    }

    const result = await prisma.$transaction(async (transaction) => {
      const purchase = await transaction.directStockPurchase.findUnique({
        where: { id: purchaseId },
        select: {
          id: true,
          purchaseNumber: true,
          isApprovedByDirector: true,
          ticketId: true,
        },
      });
      if (!purchase) {
        throw new Error("Pembelian langsung tidak ditemukan.");
      }
      if (!purchase.isApprovedByDirector) {
        throw new Error(
          "Pembelian langsung harus disetujui Direktur sebelum diterima.",
        );
      }

      const financeProof = await transaction.paymentTransaction.findFirst({
        where: {
          directStockPurchaseId: purchase.id,
          status: PaymentStatus.PAID,
          proofOfTransferUrl: { not: null },
        },
        select: { id: true },
      });
      if (!financeProof) {
        throw new Error(
          "Bukti pembayaran dari Keuangan wajib diunggah sebelum penerimaan.",
        );
      }

      const receipt = await transaction.directStockPurchase.updateMany({
        where: {
          id: purchaseId,
          status: DirectStockPurchaseStatus.PENDING_RECEIPT,
        },
        data: {
          status: DirectStockPurchaseStatus.RECEIVED,
          receivedAt: new Date(),
          receivedById: session.user.id,
          arrivalPhotoUrl: receivedPhotos[0],
          receivedPhotos,
        },
      });
      if (receipt.count !== 1) {
        throw new Error(
          "Pembelian tidak ditemukan atau sudah pernah diterima.",
        );
      }

      const receivedPurchase =
        await transaction.directStockPurchase.findUniqueOrThrow({
          where: { id: purchaseId },
          select: {
            vendorName: true,
            notes: true,
            items: {
              select: {
                stockItemId: true,
                itemName: true,
                unit: true,
                quantity: true,
                unitPrice: true,
              },
            },
          },
        });
      const groupedItems = new Map<
        string,
        {
          itemName: string;
          unit: string;
          quantity: Prisma.Decimal;
          purchaseValue: Prisma.Decimal;
        }
      >();
      for (const item of receivedPurchase.items) {
        const group = groupedItems.get(item.stockItemId) ?? {
          itemName: item.itemName,
          unit: item.unit,
          quantity: new Prisma.Decimal(0),
          purchaseValue: new Prisma.Decimal(0),
        };
        const receivedQuantity = decimalFromScaledInteger(item.quantity);
        group.quantity = group.quantity.plus(receivedQuantity);
        group.purchaseValue = group.purchaseValue.plus(
          receivedQuantity.mul(decimalFromScaledInteger(item.unitPrice)),
        );
        groupedItems.set(item.stockItemId, group);
      }

      for (const [stockItemId, group] of groupedItems) {
        const stockItem = await transaction.stockItem.findUniqueOrThrow({
          where: { id: stockItemId },
          select: { stockQuantity: true, unitPrice: true },
        });
        const previousValue = decimalFromScaledInteger(
          stockItem.stockQuantity,
        ).mul(decimalFromScaledInteger(stockItem.unitPrice));
        const newQuantity = decimalFromScaledInteger(
          stockItem.stockQuantity,
        ).plus(group.quantity);
        const averageUnitPrice = previousValue
          .plus(group.purchaseValue)
          .div(newQuantity)
          .toDecimalPlaces(2);
        await transaction.stockItem.update({
          where: { id: stockItemId },
          data: {
            stockQuantity: scaledIntegerFromDecimal(newQuantity),
            unitPrice: scaledIntegerFromDecimal(averageUnitPrice),
          },
        });
        await transaction.stockMovement.create({
          data: {
            stockItemId,
            type: "IN",
            materialName: group.itemName,
            quantity: scaledIntegerFromDecimal(group.quantity),
            unit: group.unit,
            reference: purchase.purchaseNumber,
            notes:
              receivedPurchase.notes?.trim() ||
              `Penerimaan pembelian langsung dari ${receivedPurchase.vendorName}.`,
            createdById: session.user.id,
          },
        });
      }
      if (purchase.ticketId) {
        const linkedTicket = await transaction.ticket.findUnique({
          where: { id: purchase.ticketId },
          select: {
            id: true,
            status: true,
            items: {
              select: {
                id: true,
                stockItemId: true,
                itemName: true,
                unit: true,
                categoryHint: true,
                status: true,
              },
            },
          },
        });
        if (linkedTicket) {
          for (const ticketItem of linkedTicket.items) {
            if (
              ticketItem.categoryHint === TicketCategoryHint.CONTRACT ||
              ticketItem.stockItemId
            ) {
              continue;
            }
            const matchedReceivedItem =
              receivedPurchase.items.find(
                (item) =>
                  normalizeTicketStockValue(item.itemName) ===
                    normalizeTicketStockValue(ticketItem.itemName) &&
                  normalizeTicketStockValue(item.unit) ===
                    normalizeTicketStockValue(ticketItem.unit),
              ) ??
              receivedPurchase.items.find(
                (item) =>
                  normalizeTicketStockValue(item.itemName) ===
                  normalizeTicketStockValue(ticketItem.itemName),
              );
            if (matchedReceivedItem) {
              await transaction.ticketItem.update({
                where: { id: ticketItem.id },
                data: { stockItemId: matchedReceivedItem.stockItemId },
              });
            }
          }
          const [unpaidPoCount, unpaidDspCount] = await Promise.all([
            transaction.purchaseOrder.count({
              where: {
                ticketId: purchase.ticketId,
                paidAt: null,
                status: { not: POStatus.REJECTED },
              },
            }),
            transaction.directStockPurchase.count({
              where: {
                ticketId: purchase.ticketId,
                id: { not: purchaseId },
                paidAt: null,
              },
            }),
          ]);
          const hasPendingNonContractItems = linkedTicket.items.some(
            (item) =>
              item.categoryHint !== TicketCategoryHint.CONTRACT &&
              item.status === FulfillmentStatus.PENDING,
          );
          if (
            (linkedTicket.status === TicketStatus.WAITING_FINANCE_PAYMENT ||
              linkedTicket.status === TicketStatus.APPROVED_DIR) &&
            unpaidPoCount === 0 &&
            unpaidDspCount === 0 &&
            hasPendingNonContractItems
          ) {
            await transaction.ticket.update({
              where: { id: purchase.ticketId },
              data: {
                status: TicketStatus.PROCESSED_LOGISTIC,
                updatedAt: new Date(),
              },
            });
          }
          await syncTicketStatus(
            transaction,
            purchase.ticketId,
            TicketStatus.COMPLETED,
          );
        }
        await transaction.ticketAuditLog.create({
          data: {
            ticketId: purchase.ticketId,
            userId: session.user.id,
            action: "DIRECT_PURCHASE_RECEIVED",
            notes: `Pembelian langsung ${purchase.purchaseNumber} diterima Logistik dengan ${receivedPhotos.length} foto bukti. Stok siap digunakan untuk Surat Jalan (DO).`,
          },
        });
      }
      return {
        purchaseNumber: purchase.purchaseNumber,
        hasLinkedTicket: Boolean(purchase.ticketId),
      };
    });
    receiptRecorded = true;

    revalidatePath("/apps/logistics/stock");
    revalidatePath("/apps/logistics");
    revalidatePath("/apps/tickets");
    revalidatePath("/apps/approvals");
    revalidatePath("/apps/finance");
    return {
      success: true,
      message: result.hasLinkedTicket
        ? `Pembelian ${result.purchaseNumber} diterima. Saldo stok bertambah dan item tiket siap dipenuhi / diterbitkan DO.`
        : `Pembelian ${result.purchaseNumber} diterima. Saldo stok telah diperbarui.`,
      purchaseNumber: result.purchaseNumber,
    };
  } catch (error) {
    if (!receiptRecorded) {
      for (const photoUrl of receivedPhotos) {
        try {
          await removeDirectStockPurchasePhoto(photoUrl);
        } catch (cleanupError) {
          console.error("Direct stock purchase photo cleanup failed:", cleanupError);
        }
      }
    }
    console.error("Direct stock purchase receipt failed:", error);
    const publicMessage =
      error instanceof DirectStockPurchasePhotoValidationError ||
      error instanceof CloudinaryConfigurationError
        ? error.message
        : error instanceof Error &&
            (error.message.startsWith("Pembelian tidak ditemukan") ||
              error.message === "Pembelian langsung tidak ditemukan." ||
              error.message ===
                "Pembelian langsung harus disetujui Direktur sebelum diterima." ||
              error.message ===
                "Bukti pembayaran dari Keuangan wajib diunggah sebelum penerimaan.")
          ? error.message
          : null;
    return directPurchaseFailure(
      publicMessage ??
        "Penerimaan pembelian gagal dicatat. Periksa data lalu coba kembali.",
    );
  }
}

export async function deleteLogisticsStockItem(
  id: string,
): Promise<TicketActionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return actionFailure("Silakan masuk sebelum menghapus barang persediaan.");
  }
  if (
    session.user.role !== UserRole.LOGISTICS &&
    session.user.role !== UserRole.ADMINISTRATIONS &&
    session.user.role !== UserRole.DIRECTOR &&
    session.user.role !== UserRole.DEPUTY_DIRECTOR
  ) {
    return actionFailure("Hanya Logistik, Administrasi, atau Direktur yang dapat menghapus barang persediaan.");
  }
  if (typeof id !== "string" || !id.trim()) {
    return actionFailure("Barang persediaan yang dipilih tidak valid.");
  }

  try {
    const item = await prisma.stockItem.findUnique({
      where: { id },
      select: { id: true, name: true },
    });
    if (!item) {
      return actionFailure("Barang persediaan sudah tidak ditemukan.");
    }
    await prisma.stockItem.delete({ where: { id: item.id } });
    revalidatePath("/apps/logistics/stock");
    revalidatePath("/apps/logistics");
    return {
      success: true,
      message: `Barang ${item.name} berhasil dihapus dari katalog persediaan.`,
    };
  } catch (error) {
    console.error("Logistics stock item deletion failed:", error);
    return actionFailure(
      "Barang gagal dihapus. Data mungkin sedang diperbarui; muat ulang halaman lalu coba kembali.",
    );
  }
}

export async function importLogisticsStockCsv(
  csvText: string,
): Promise<TicketActionResult & { importedCount?: number }> {
  const session = await auth();
  if (!session?.user?.id) {
    return actionFailure("Silakan masuk sebelum mengimpor katalog stok.");
  }
  if (!canOperateLogisticsActions(session.user.role)) {
    return actionFailure("Hanya Logistik atau pimpinan berwenang yang dapat mengimpor katalog stok.");
  }
  if (typeof csvText !== "string" || csvText.length > 1_000_000) {
    return actionFailure("File CSV tidak valid atau melebihi batas 1 MB.");
  }

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < csvText.length; index += 1) {
    const character = csvText[index];
    if (quoted) {
      if (character === '"') {
        if (csvText[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += character;
      }
      continue;
    }
    if (character === '"' && field.length === 0) {
      quoted = true;
    } else if (character === ",") {
      row.push(field);
      field = "";
    } else if (character === "\n" || character === "\r") {
      row.push(field);
      field = "";
      if (row.some((cell) => cell.trim() !== "")) rows.push(row);
      row = [];
      if (character === "\r" && csvText[index + 1] === "\n") index += 1;
    } else if (character === '"') {
      return actionFailure("Format CSV salah: tanda kutip tidak berpasangan.");
    } else {
      field += character;
    }
  }
  if (quoted) {
    return actionFailure("Format CSV salah: tanda kutip tidak berpasangan.");
  }
  row.push(field);
  if (row.some((cell) => cell.trim() !== "")) rows.push(row);

  const header = rows.shift()?.map((cell) => cell.trim().toLocaleLowerCase("id-ID"));
  const expectedHeader = [
    "sku",
    "nama barang",
    "satuan",
    "stok",
    "batas minimum",
    "harga satuan",
  ];
  if (
    !header ||
    expectedHeader.some((cell, index) => header[index] !== cell) ||
    rows.length < 1 ||
    rows.length > 500
  ) {
    return actionFailure(
      "CSV harus memiliki header SKU, Nama Barang, Satuan, Stok, Batas Minimum, Harga Satuan dan 1-500 baris data.",
    );
  }

  const seenSkus = new Set<string>();
  const importedItems: {
    sku: string;
    name: string;
    unit: string;
    stockQuantity: bigint;
    minimumStock: bigint;
    unitPrice: bigint;
  }[] = [];
  for (const [index, values] of rows.entries()) {
    const [rawSku, rawName, rawUnit, rawQuantity, rawMinimum, rawPrice] = values;
    const sku = rawSku?.trim().toUpperCase();
    const name = rawName?.trim();
    const unit = rawUnit?.trim();
    const decimalFields = [
      { value: rawQuantity, scale: 3, precision: 14 },
      { value: rawMinimum, scale: 3, precision: 14 },
      { value: rawPrice, scale: 2, precision: 18 },
    ];
    const decimalInputsValid = decimalFields.every(
      ({ value, scale, precision }) =>
        typeof value === "string" &&
        new RegExp(
          `^\\d{1,${precision - scale}}(?:\\.\\d{1,${scale}})?$`,
        ).test(value.trim()),
    );
    if (
      values.length < 6 ||
      !sku ||
      !/^[A-Z0-9][A-Z0-9._-]{1,63}$/.test(sku) ||
      !name ||
      name.length > 120 ||
      !unit ||
      unit.length > 24 ||
      !decimalInputsValid
    ) {
      return actionFailure(`Data pada baris ${index + 2} tidak valid.`);
    }
    if (seenSkus.has(sku)) {
      return actionFailure(`SKU ${sku} duplikat pada file CSV.`);
    }
    seenSkus.add(sku);
    importedItems.push({
      sku,
      name,
      unit,
      stockQuantity: scaledIntegerFromDecimal(rawQuantity.trim()),
      minimumStock: scaledIntegerFromDecimal(rawMinimum.trim()),
      unitPrice: scaledIntegerFromDecimal(rawPrice.trim()),
    });
  }

  try {
    await prisma.$transaction(async (transaction) => {
      for (const item of importedItems) {
        await transaction.stockItem.upsert({
          where: { sku: item.sku },
          update: {
            name: item.name,
            unit: item.unit,
            stockQuantity: item.stockQuantity,
            minimumStock: item.minimumStock,
            unitPrice: item.unitPrice,
          },
          create: item,
        });
      }
    });
  } catch (error) {
    console.error("Logistics stock CSV import failed:", error);
    return actionFailure(
      "Impor CSV gagal. Tidak ada perubahan yang disimpan; periksa data lalu coba kembali.",
    );
  }

  revalidatePath("/apps/logistics/stock");
  revalidatePath("/apps/logistics");
  return {
    success: true,
    importedCount: importedItems.length,
    message: `${importedItems.length} barang berhasil diimpor atau diperbarui.`,
  };
}

export async function createTicket(
  input: CreateTicketInput,
): Promise<TicketActionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return actionFailure("Silakan masuk sebelum membuat tiket.");
  }

  if (!input || typeof input !== "object") {
    return actionFailure("Data tiket tidak valid.");
  }

  if (
    typeof input.title !== "string" ||
    input.title.trim().length < 3 ||
    input.title.trim().length > 160
  ) {
    return actionFailure("Judul harus terdiri dari 3 sampai 160 karakter.");
  }
  if (
    !isTicketType(input.type) ||
    !isTicketPriority(input.priority) ||
    (input.requestCategory !== undefined &&
      !Object.values(TicketRequestCategory).includes(input.requestCategory)) ||
    !Array.isArray(input.items) ||
    input.items.length > 100
  ) {
    return actionFailure("Jenis, prioritas, atau rincian tiket tidak valid.");
  }
  const submitImmediately = input.submitImmediately === true;
  const rawRental = input.rentalDetails;
  const isRentalTicket = rawRental !== undefined && rawRental !== null;
  let resolvedRentalTicketType:
    | typeof HOUSE_RENTAL_REQUEST_TYPE
    | typeof VEHICLE_RENTAL_REQUEST_TYPE
    | null = null;
  let normalizedRentalDetails: {
    rentalType: "HOUSE" | "VEHICLE";
    usageScope: RentalUsageScope;
    assetName: string;
    propertyAddress: string | null;
    landlordName: string | null;
    landlordPhone: string | null;
    occupantCount: number | null;
    codeOrPlate: string | null;
    periodType: RentalPeriodType;
    startDate: Date | null;
    endDate: Date | null;
    duration: number;
  } | null = null;

  if (isRentalTicket) {
    if (typeof rawRental !== "object") {
      return actionFailure("Detail sewa tidak valid.");
    }
    if (rawRental.rentalType !== "HOUSE" && rawRental.rentalType !== "VEHICLE") {
      return actionFailure("Jenis sewa harus Rumah Sewa atau Kendaraan Sewa.");
    }
    if (
      typeof rawRental.assetName !== "string" ||
      rawRental.assetName.trim().length < 2 ||
      rawRental.assetName.trim().length > 160
    ) {
      return actionFailure("Nama aset / properti / kendaraan sewa wajib diisi (2–160 karakter).");
    }
    const rentalUsageScope: RentalUsageScope =
      rawRental.rentalType === "HOUSE"
        ? "PROJECT"
        : rawRental.usageScope === "OPERATIONAL"
          ? "OPERATIONAL"
          : "PROJECT";
    if (
      rawRental.usageScope !== undefined &&
      !RENTAL_USAGE_SCOPES.includes(rawRental.usageScope)
    ) {
      return actionFailure("Cakupan penggunaan sewa tidak valid.");
    }
    if (rawRental.rentalType === "HOUSE" && !input.projectId?.trim()) {
      return actionFailure(
        "Biaya Rumah Sewa Tukang wajib dihubungkan ke Project aktif.",
      );
    }
    if (
      rawRental.rentalType === "VEHICLE" &&
      rentalUsageScope === "PROJECT" &&
      !input.projectId?.trim()
    ) {
      return actionFailure(
        "Kendaraan Sewa untuk proyek wajib dihubungkan ke Project aktif.",
      );
    }
    const periodType = rawRental.periodType ?? "MONTHLY";
    if (!RENTAL_PERIOD_TYPES.includes(periodType)) {
      return actionFailure("Periode sewa tidak valid.");
    }
    const duration = rawRental.duration ?? 1;
    if (
      typeof duration !== "number" ||
      !Number.isFinite(duration) ||
      duration <= 0 ||
      duration > 3650
    ) {
      return actionFailure("Durasi sewa harus lebih besar dari 0.");
    }
    if (
      rawRental.occupantCount !== undefined &&
      rawRental.occupantCount !== null &&
      (typeof rawRental.occupantCount !== "number" ||
        !Number.isInteger(rawRental.occupantCount) ||
        rawRental.occupantCount < 1 ||
        rawRental.occupantCount > 1000)
    ) {
      return actionFailure("Jumlah penghuni rumah sewa harus berupa angka bulat minimal 1.");
    }
    const parseRentalDate = (raw: string | null | undefined, label: string) => {
      if (!raw || typeof raw !== "string" || !raw.trim()) return { ok: true as const, date: null };
      const parsed = new Date(raw.trim());
      if (Number.isNaN(parsed.getTime())) {
        return { ok: false as const, message: `${label} tidak valid.` };
      }
      return { ok: true as const, date: parsed };
    };
    const parsedStart = parseRentalDate(rawRental.startDate, "Tanggal mulai sewa");
    if (!parsedStart.ok) return actionFailure(parsedStart.message);
    const parsedEnd = parseRentalDate(rawRental.endDate, "Tanggal selesai sewa");
    if (!parsedEnd.ok) return actionFailure(parsedEnd.message);
    if (parsedStart.date && parsedEnd.date && parsedEnd.date < parsedStart.date) {
      return actionFailure("Tanggal selesai sewa tidak boleh lebih awal dari tanggal mulai.");
    }
    if (
      (rawRental.propertyAddress && rawRental.propertyAddress.length > 300) ||
      (rawRental.landlordName && rawRental.landlordName.length > 120) ||
      (rawRental.landlordPhone && rawRental.landlordPhone.length > 40) ||
      (rawRental.codeOrPlate && rawRental.codeOrPlate.length > 40)
    ) {
      return actionFailure("Detail alamat, pemilik, telepon, atau plat kendaraan terlalu panjang.");
    }
    resolvedRentalTicketType =
      rawRental.rentalType === "HOUSE"
        ? HOUSE_RENTAL_REQUEST_TYPE
        : VEHICLE_RENTAL_REQUEST_TYPE;
    normalizedRentalDetails = {
      rentalType: rawRental.rentalType,
      usageScope: rentalUsageScope,
      assetName: rawRental.assetName.trim(),
      propertyAddress:
        rawRental.rentalType === "HOUSE"
          ? rawRental.propertyAddress?.trim() || null
          : null,
      landlordName: rawRental.landlordName?.trim() || null,
      landlordPhone: rawRental.landlordPhone?.trim() || null,
      occupantCount:
        rawRental.rentalType === "HOUSE"
          ? (rawRental.occupantCount ?? null)
          : null,
      codeOrPlate:
        rawRental.rentalType === "VEHICLE"
          ? rawRental.codeOrPlate?.trim() || null
          : null,
      periodType,
      startDate: parsedStart.date,
      endDate: parsedEnd.date,
      duration,
    };
  }

  const requestCategory =
    input.requestCategory ??
    (input.type === TicketType.OPERATIONAL
      ? TicketRequestCategory.OPS
      : input.type === TicketType.MATERIAL
        ? TicketRequestCategory.MATERIAL
        : TicketRequestCategory.OFFICE);
  const isWarehouseRequest =
    requestCategory === TicketRequestCategory.WAREHOUSE;
  const isFieldRequest =
    !isRentalTicket && requestCategory === TicketRequestCategory.FIELD;
  const isShippingCostRequest =
    requestCategory === TicketRequestCategory.SHIPPING_COST;
  const isOfficeRequest =
    !isRentalTicket && requestCategory === TicketRequestCategory.OFFICE;
  const isAPHRequest = requestCategory === TicketRequestCategory.APH;
  const isInternalFundingRequest =
    !isRentalTicket &&
    [
      TicketRequestCategory.REIMBURSEMENT,
      TicketRequestCategory.KASBON,
      TicketRequestCategory.OPERATING_EXPENSE,
    ].some((category) => category === requestCategory);
  if (
    isShippingCostRequest &&
    session.user.role !== UserRole.LOGISTICS &&
    session.user.role !== UserRole.DIRECTOR &&
    session.user.role !== UserRole.DEPUTY_DIRECTOR
  ) {
    return actionFailure(
      "Permintaan biaya pengiriman hanya dapat dibuat oleh Logistik, Direktur, atau Wakil Direktur.",
    );
  }
  const isFieldTeamInternalFundingRequest =
    requestCategory === TicketRequestCategory.REIMBURSEMENT ||
    requestCategory === TicketRequestCategory.KASBON;
  const isMoverReimbursementRequest =
    requestCategory === TicketRequestCategory.REIMBURSEMENT;
  if (
    isInternalFundingRequest &&
    session.user.role !== UserRole.DRAFTER &&
    session.user.role !== UserRole.DEPUTY_DIRECTOR &&
    !(
      (session.user.role === UserRole.FIELD_TEAM ||
        session.user.role === UserRole.KOORDINATOR) &&
      isFieldTeamInternalFundingRequest
    ) &&
    !(
      session.user.role === UserRole.MOVER &&
      isMoverReimbursementRequest
    )
  ) {
    return actionFailure(
      "Pengajuan reimbursement dan kasbon hanya dapat dibuat oleh Drafter, Tim Lapangan, atau Koordinator Lapangan.",
    );
  }
  if (
    isOfficeRequest &&
    session.user.role !== UserRole.ADMINISTRATIONS &&
    session.user.role !== UserRole.DRAFTER &&
    session.user.role !== UserRole.FINANCE &&
    session.user.role !== UserRole.DEPUTY_DIRECTOR
  ) {
    return actionFailure(
      "Permintaan belanja kantor hanya dapat dibuat oleh Admin, Drafter, Keuangan, atau Wakil Direktur.",
    );
  }
  const canRequestFieldCost =
    session.user.role === UserRole.DIRECTOR ||
    session.user.role === UserRole.DEPUTY_DIRECTOR ||
    session.user.role === UserRole.KOORDINATOR ||
    session.user.role === UserRole.FIELD_TEAM;
  if (
    isFieldRequest &&
    (!canRequestFieldCost ||
      (input.fieldCategory !== TicketFieldCategory.LABOR &&
        input.fieldCategory !== TicketFieldCategory.HAULING))
  ) {
    return actionFailure(
      "Biaya Upah Tukang dan Biaya Langsir hanya dapat diajukan oleh Direktur, Koordinator Lapangan, atau Tim Lapangan.",
    );
  }
  if (
    session.user.role === UserRole.FIELD_TEAM &&
    isInternalFundingRequest &&
    !isFieldTeamInternalFundingRequest
  ) {
    return actionFailure(
      "Tim Lapangan hanya dapat mengajukan material, kebutuhan lapangan, Operasional, Reimbursement, atau Kasbon.",
    );
  }
  if (
    session.user.role === UserRole.MOVER &&
    isInternalFundingRequest &&
    !isMoverReimbursementRequest
  ) {
    return actionFailure(
      "Pengangkut hanya dapat membuat pengajuan reimbursement.",
    );
  }
  const receiptFiles = input.receiptFiles ?? [];
  if (
    !Array.isArray(receiptFiles) ||
    receiptFiles.length > 5 ||
    receiptFiles.some(
      (file) =>
        !(file instanceof File) ||
        file.size < 1 ||
        file.size > 10 * 1024 * 1024 ||
        ![
          "application/pdf",
          "image/jpeg",
          "image/png",
          "image/webp",
        ].includes(file.type),
    ) ||
    (requestCategory !== TicketRequestCategory.REIMBURSEMENT &&
      receiptFiles.length > 0) ||
    (requestCategory === TicketRequestCategory.REIMBURSEMENT &&
      receiptFiles.length === 0)
  ) {
    return actionFailure(
      "Bukti struk/nota tidak valid; reimbursement wajib menyertakan minimal satu bukti.",
    );
  }
  const deliveryReceiptFile = input.deliveryReceiptFile;
  if (
    (isShippingCostRequest &&
      (!(deliveryReceiptFile instanceof File) ||
        deliveryReceiptFile.size < 1 ||
        deliveryReceiptFile.size > 10 * 1024 * 1024 ||
        !["pdf", "jpg", "jpeg", "png", "webp"].includes(
          deliveryReceiptFile.name.split(".").at(-1)?.toLowerCase() ?? "",
        ))) ||
    (!isShippingCostRequest && deliveryReceiptFile !== undefined)
  ) {
    return actionFailure(
      "Tiket pengiriman wajib menyertakan resi PDF, JPG, PNG, atau WEBP maksimal 10 MB.",
    );
  }
  if (
    isAPHRequest &&
    session.user.role !== UserRole.DIRECTOR &&
    session.user.role !== UserRole.DEPUTY_DIRECTOR &&
    session.user.role !== UserRole.FINANCE
  ) {
    return actionFailure("APH hanya dapat diminta oleh Direktur, Wakil Direktur, atau Keuangan.");
  }
  const requiresProject =
    requestCategory === TicketRequestCategory.MATERIAL ||
    requestCategory === TicketRequestCategory.WAREHOUSE ||
    isFieldRequest ||
    normalizedRentalDetails?.usageScope === "PROJECT";
  const isDirectStore =
    isFieldRequest &&
    input.fieldCategory === TicketFieldCategory.DIRECT_STORE;
  const requiresRecipientPayment =
    isFieldRequest &&
    input.fieldCategory !== undefined &&
    input.fieldCategory !== TicketFieldCategory.DIRECT_STORE;
  const isOperationalFunding =
    !isRentalTicket && requestCategory === TicketRequestCategory.OPS;
  const requiresRequestedAmount =
    requiresRecipientPayment ||
    isOperationalFunding ||
    isAPHRequest ||
    isInternalFundingRequest ||
    isShippingCostRequest ||
    isRentalTicket;
  let operationalRecipient: {
    name: string;
    bankName: string;
    accountNumber: string;
  } | null = null;
  const expectedType = isRentalTicket
    ? input.type === TicketType.COST
      ? TicketType.COST
      : TicketType.OPERATIONAL
    : requestCategory === TicketRequestCategory.OPS
      ? TicketType.OPERATIONAL
      : requestCategory === TicketRequestCategory.MATERIAL ||
          isWarehouseRequest ||
          isDirectStore
        ? TicketType.MATERIAL
        : TicketType.COST;

  if (isAPHRequest) {
    if (
      !input.requestPaymentMethod ||
      !Object.values(POPaymentMethod).includes(input.requestPaymentMethod) ||
      !isBoundedText(input.requestPaymentDescription, 2000) ||
      (input.requestPaymentMethod === POPaymentMethod.TRANSFER &&
        !isBoundedText(input.transferDestination, 300)) ||
      (input.requestPaymentMethod === POPaymentMethod.CASH &&
        input.transferDestination !== undefined)
    ) {
      return actionFailure(
        "Metode pembayaran, tujuan transfer, atau keterangan APH tidak valid.",
      );
    }
  } else if (
    !isRentalTicket &&
    (input.requestPaymentMethod !== undefined ||
      input.transferDestination !== undefined ||
      input.requestPaymentDescription !== undefined)
  ) {
    return actionFailure("Detail pembayaran APH tidak boleh digunakan pada tiket lain.");
  }
  if (
    isRentalTicket &&
    input.transferDestination !== undefined &&
    typeof input.transferDestination === "string" &&
    input.transferDestination.trim().length > 300
  ) {
    return actionFailure("Keterangan tujuan transfer sewa maksimal 300 karakter.");
  }

  if (
    (isFieldRequest &&
      (!input.fieldCategory ||
        !Object.values(TicketFieldCategory).includes(input.fieldCategory) ||
        input.fieldCategory === TicketFieldCategory.DIRECT_STORE)) ||
    (!isFieldRequest && input.fieldCategory !== undefined) ||
    input.type !== expectedType
  ) {
    return actionFailure("Kategori permintaan tidak sesuai dengan jenis tiket.");
  }
  if (isShippingCostRequest) {
    if (
      typeof input.relatedDocumentNumbers !== "string" ||
      !input.relatedDocumentNumbers.trim() ||
      input.relatedDocumentNumbers.length > 2000 ||
      input.items.length > 0
    ) {
      return actionFailure(
        "Pilih minimal satu PO barang yang valid untuk tiket pengiriman.",
      );
    }
  } else if (input.relatedDocumentNumbers !== undefined) {
    return actionFailure(
      "PO terkait hanya dapat digunakan pada tiket pengiriman barang.",
    );
  }
  if (
    input.moverAssigneeId !== undefined &&
    !canOperateLogisticsActions(session.user.role)
  ) {
    return actionFailure(
      "Mover hanya dapat dipilih oleh Koordinator Logistik atau pimpinan berwenang.",
    );
  }
  if (isRentalTicket) {
    if (
      typeof input.requestedAmount !== "number" ||
      !Number.isFinite(input.requestedAmount) ||
      input.requestedAmount <= 0 ||
      input.requestedAmount > Number.MAX_SAFE_INTEGER
    ) {
      return actionFailure("Nominal pengajuan sewa harus lebih besar dari 0.");
    }
    if (input.items.length > 0) {
      return actionFailure(
        "Pengajuan sewa tidak boleh berisi rincian item material.",
      );
    }
    const hasAnyBankInput = Boolean(
      input.recipientName?.trim() ||
        input.bankName?.trim() ||
        input.accountNumber?.trim(),
    );
    if (hasAnyBankInput) {
      if (
        typeof input.recipientName !== "string" ||
        input.recipientName.trim().length < 2 ||
        input.recipientName.trim().length > 120 ||
        typeof input.bankName !== "string" ||
        input.bankName.trim().length < 2 ||
        input.bankName.trim().length > 80 ||
        typeof input.accountNumber !== "string" ||
        !/^[0-9]{6,30}$/.test(input.accountNumber.trim())
      ) {
        return actionFailure(
          "Lengkapi nama pemilik rekening, nama bank, dan nomor rekening tujuan sewa dengan benar.",
        );
      }
      operationalRecipient = {
        name: input.recipientName.trim(),
        bankName: input.bankName.trim(),
        accountNumber: input.accountNumber.trim(),
      };
    } else if (requestCategory === TicketRequestCategory.OPS) {
      const requesterProfile = await prisma.user.findUnique({
        where: { id: session.user.id },
        select: {
          bankName: true,
          bankAccountName: true,
          bankAccountNumber: true,
        },
      });
      if (
        requesterProfile?.bankName?.trim() &&
        requesterProfile.bankAccountName?.trim() &&
        requesterProfile.bankAccountNumber &&
        /^[0-9]{6,30}$/.test(requesterProfile.bankAccountNumber)
      ) {
        operationalRecipient = {
          name: requesterProfile.bankAccountName.trim(),
          bankName: requesterProfile.bankName.trim(),
          accountNumber: requesterProfile.bankAccountNumber,
        };
      }
    }
  } else if (requiresRecipientPayment) {
    if (
      typeof input.recipientName !== "string" ||
      input.recipientName.trim().length < 2 ||
      input.recipientName.trim().length > 120 ||
      typeof input.bankName !== "string" ||
      input.bankName.trim().length < 2 ||
      input.bankName.trim().length > 80 ||
      typeof input.accountNumber !== "string" ||
      !/^[0-9]{6,30}$/.test(input.accountNumber.trim()) ||
      typeof input.requestedAmount !== "number" ||
      !Number.isSafeInteger(input.requestedAmount) ||
      input.requestedAmount <= 0 ||
      input.requestedAmount > Number.MAX_SAFE_INTEGER
    ) {
      return actionFailure(
        "Nama penerima, bank, nomor rekening, dan biaya wajib diisi dengan benar.",
      );
    }
    if (input.items.length > 0) {
      return actionFailure(
        "Permintaan biaya lapangan tidak boleh berisi rincian material.",
      );
    }
  } else if (isOperationalFunding) {
    if (
      typeof input.requestedAmount !== "number" ||
      !Number.isSafeInteger(input.requestedAmount) ||
      input.requestedAmount <= 0 ||
      input.requestedAmount > Number.MAX_SAFE_INTEGER
    ) {
      return actionFailure(
        "Jumlah dana operasional harus berupa angka lebih besar dari 0.",
      );
    }
    if (input.items.length > 0) {
      return actionFailure(
        "Permintaan dana operasional tidak boleh berisi rincian material.",
      );
    }
    const requesterProfile = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: {
        name: true,
        bankName: true,
        bankAccountName: true,
        bankAccountNumber: true,
      },
    });
    if (
      !requesterProfile?.bankName?.trim() ||
      !requesterProfile.bankAccountName?.trim() ||
      !requesterProfile.bankAccountNumber ||
      !/^[0-9]{6,30}$/.test(requesterProfile.bankAccountNumber)
    ) {
      return actionFailure(
        "Lengkapi nama bank, nama pemilik rekening, dan nomor rekening di Profil Saya sebelum mengajukan dana operasional.",
      );
    }
    operationalRecipient = {
      name: requesterProfile.bankAccountName.trim(),
      bankName: requesterProfile.bankName.trim(),
      accountNumber: requesterProfile.bankAccountNumber,
    };
  } else if (isAPHRequest) {
    if (
      typeof input.requestedAmount !== "number" ||
      !Number.isSafeInteger(input.requestedAmount) ||
      input.requestedAmount <= 0 ||
      input.requestedAmount > Number.MAX_SAFE_INTEGER
    ) {
      return actionFailure(
        "Jumlah dana APH harus berupa angka lebih besar dari 0.",
      );
    }
    if (input.items.length > 0) {
      return actionFailure("Permintaan dana APH tidak menggunakan rincian item.");
    }
  } else if (isInternalFundingRequest) {
    if (
      typeof input.requestedAmount !== "number" ||
      !Number.isSafeInteger(input.requestedAmount) ||
      input.requestedAmount <= 0 ||
      input.requestedAmount > Number.MAX_SAFE_INTEGER
    ) {
      return actionFailure("Nominal reimbursement/kasbon harus lebih besar dari 0.");
    }
    if (!isBoundedText(input.description, 5100)) {
      return actionFailure("Keterangan pengajuan wajib diisi.");
    }
    if (input.items.length > 0) {
      return actionFailure(
        "Pengajuan reimbursement/kasbon tidak menggunakan rincian barang.",
      );
    }
  } else if (isShippingCostRequest) {
    if (
      typeof input.requestedAmount !== "number" ||
      !Number.isSafeInteger(input.requestedAmount) ||
      input.requestedAmount <= 0 ||
      input.requestedAmount > Number.MAX_SAFE_INTEGER
    ) {
      return actionFailure(
        "Biaya pengiriman harus berupa angka lebih besar dari 0.",
      );
    }
    if (input.items.length > 0) {
      return actionFailure(
        "Tiket pengiriman barang menggunakan rincian PO, bukan rincian item manual.",
      );
    }
  } else if (input.items.length < 1) {
    return actionFailure("Tambahkan setidaknya satu rincian item.");
  }
  if (
    input.description !== undefined &&
    (typeof input.description !== "string" || input.description.length > 10000)
  ) {
    return actionFailure("Deskripsi tiket terlalu panjang atau tidak valid.");
  }
  if (
    input.projectId !== undefined &&
    (typeof input.projectId !== "string" || input.projectId.length > 100)
  ) {
    return actionFailure("Proyek yang dipilih tidak valid.");
  }
  if (requiresProject && !input.projectId) {
    return actionFailure(
      "Pilih proyek agar biaya dan pengiriman material dapat dilacak.",
    );
  }
  if (
    input.attachmentUrl !== undefined &&
    (typeof input.attachmentUrl !== "string" ||
      input.attachmentUrl.length > 2048 ||
      !validHttpUrl(input.attachmentUrl))
  ) {
    return actionFailure("Lampiran harus berupa URL HTTP atau HTTPS yang valid.");
  }

  let relatedPoIds: string[] = [];
  if (isShippingCostRequest) {
    const relatedDocumentNumbers = [
      ...new Set(
        (input.relatedDocumentNumbers ?? "")
          .split(",")
          .map((number) => number.trim())
          .filter(Boolean)
          .map((number) => number.toLocaleUpperCase("id-ID")),
      ),
    ];
    if (
      relatedDocumentNumbers.length > 20 ||
      relatedDocumentNumbers.some((number) => number.length > 120)
    ) {
      return actionFailure(
        "Maksimal 20 PO dapat dipilih; tiap nomor PO maksimal 120 karakter.",
      );
    }
    const purchaseOrders = await prisma.purchaseOrder.findMany({
      where: {
        OR: relatedDocumentNumbers.map((number) => ({
          poNumber: { equals: number, mode: "insensitive" as const },
        })),
      },
      select: { id: true, poNumber: true },
    });
    const purchaseOrdersByNumber = new Map(
      purchaseOrders.map((purchaseOrder) => [
        purchaseOrder.poNumber.toLocaleLowerCase("id-ID"),
        purchaseOrder,
      ]),
    );
    const unresolvedNumbers: string[] = [];
    for (const number of relatedDocumentNumbers) {
      const purchaseOrder = purchaseOrdersByNumber.get(
        number.toLocaleLowerCase("id-ID"),
      );
      if (purchaseOrder) {
        relatedPoIds.push(purchaseOrder.id);
      } else {
        unresolvedNumbers.push(number);
      }
    }
    if (unresolvedNumbers.length > 0) {
      return actionFailure(
        `PO tidak ditemukan: ${unresolvedNumbers.join(", ")}.`,
      );
    }
  }

  const supportsItemSource =
    input.type === TicketType.MATERIAL &&
    (requestCategory === TicketRequestCategory.MATERIAL ||
      isWarehouseRequest);
  const stockItemIds = input.items.flatMap((item) =>
    typeof item?.stockItemId === "string" ? [item.stockItemId] : [],
  );
  const warehouseStockItems = stockItemIds.length
    ? await prisma.stockItem.findMany({
        where: { id: { in: [...new Set(stockItemIds)] } },
        select: { id: true, name: true, unit: true },
      })
    : [];
  if (warehouseStockItems.length !== new Set(stockItemIds).size) {
    return actionFailure("Pilih barang yang masih tersedia di katalog gudang.");
  }
  const warehouseItemsById = new Map(
    warehouseStockItems.map((item) => [item.id, item]),
  );
  const selectedStockIds = new Set<string>();
  const contractIds = input.items.flatMap((item) =>
    item?.categoryHint === TicketCategoryHint.CONTRACT &&
    typeof item.materialContractId === "string"
      ? [item.materialContractId]
      : [],
  );
  const materialContracts = contractIds.length
    ? await prisma.materialContract.findMany({
        where: { id: { in: [...new Set(contractIds)] }, isActive: true },
        select: {
          id: true,
          contractNumber: true,
          materialType: true,
          unit: true,
          unitPrice: true,
          startDate: true,
          endDate: true,
        },
      })
    : [];
  const contractsById = new Map(
    materialContracts.map((contract) => [contract.id, contract]),
  );
  const items: TicketItemInput[] = [];
  for (const item of input.items) {
    const categoryHint = supportsItemSource
      ? item?.categoryHint ?? TicketCategoryHint.WAREHOUSE
      : TicketCategoryHint.PURCHASE;
    const contract =
      categoryHint === TicketCategoryHint.CONTRACT &&
      typeof item?.materialContractId === "string"
        ? contractsById.get(item.materialContractId)
        : undefined;
    if (categoryHint === TicketCategoryHint.CONTRACT) {
      const today = getJakartaDateOnlyUtc();
      if (
        isWarehouseRequest ||
        requestCategory !== TicketRequestCategory.MATERIAL ||
        !contract ||
        contract.startDate > today ||
        (contract.endDate && contract.endDate < today)
      ) {
        return actionFailure(
          "Pilih kontrak pasir/batu yang masih aktif dan berlaku untuk item ini.",
        );
      }
    }
    const stockItem =
      typeof item?.stockItemId === "string"
        ? warehouseItemsById.get(item.stockItemId)
        : undefined;
    const expectedDeliveryDate =
      typeof item?.expectedDeliveryDate === "string"
        ? item.expectedDeliveryDate
        : undefined;
    const parsedDeliveryDate = expectedDeliveryDate
      ? new Date(`${expectedDeliveryDate}T00:00:00.000Z`)
      : null;
    if (
      !item ||
      (supportsItemSource &&
        !Object.values(TicketCategoryHint).includes(categoryHint)) ||
      (isWarehouseRequest &&
        categoryHint !== TicketCategoryHint.WAREHOUSE) ||
      (categoryHint === TicketCategoryHint.WAREHOUSE &&
        isWarehouseRequest &&
        !stockItem) ||
      (item.stockItemId !== undefined &&
        (typeof item.stockItemId !== "string" || !stockItem)) ||
      (categoryHint === TicketCategoryHint.WAREHOUSE &&
        (!expectedDeliveryDate ||
          !/^\d{4}-\d{2}-\d{2}$/.test(expectedDeliveryDate) ||
          !parsedDeliveryDate ||
          Number.isNaN(parsedDeliveryDate.getTime()) ||
          parsedDeliveryDate.toISOString().slice(0, 10) !==
            expectedDeliveryDate)) ||
      (!stockItem &&
        !contract &&
        (typeof item.itemName !== "string" ||
          item.itemName.trim().length < 1 ||
          item.itemName.trim().length > 160 ||
          typeof item.unit !== "string" ||
          item.unit.trim().length < 1 ||
          item.unit.trim().length > 32)) ||
      typeof item.quantity !== "number" ||
      !Number.isFinite(item.quantity) ||
      item.quantity <= 0 ||
      item.quantity > 1_000_000_000 ||
      (item.stockItemId !== undefined &&
        selectedStockIds.has(item.stockItemId)) ||
      (item.estimatedCost !== undefined &&
        item.estimatedCost !== null &&
        (typeof item.estimatedCost !== "number" ||
          !Number.isFinite(item.estimatedCost) ||
          item.estimatedCost < 0 ||
          item.estimatedCost > 1_000_000_000_000_000))
    ) {
      return actionFailure("Periksa nama, jumlah, satuan, dan biaya setiap item.");
    }
    if (item.stockItemId) {
      selectedStockIds.add(item.stockItemId);
    }
    items.push({
      stockItemId: item.stockItemId,
      itemName:
        stockItem?.name ??
        (contract ? contract.materialType : item.itemName.trim()),
      quantity: item.quantity,
      unit: stockItem?.unit ?? (contract ? contract.unit : item.unit.trim()),
      estimatedCost: contract
        ? contract.unitPrice
        : categoryHint === TicketCategoryHint.WAREHOUSE
          ? null
          : item.estimatedCost,
      categoryHint,
      materialContractId: contract?.id ?? null,
      expectedDeliveryDate:
        categoryHint === TicketCategoryHint.WAREHOUSE ||
        (contract &&
          expectedDeliveryDate &&
          /^\d{4}-\d{2}-\d{2}$/.test(expectedDeliveryDate) &&
          parsedDeliveryDate &&
          !Number.isNaN(parsedDeliveryDate.getTime()))
          ? expectedDeliveryDate
          : null,
    });
  }

  const moverAssignee = input.moverAssigneeId
    ? await prisma.user.findFirst({
        where: {
          id: input.moverAssigneeId,
          role: UserRole.MOVER,
          isActive: true,
        },
        select: { id: true },
      })
    : null;
  if (input.moverAssigneeId && !moverAssignee) {
    return actionFailure("Mover tidak ditemukan atau sudah tidak aktif.");
  }

  let projectFieldPic: { id: string; role: UserRole } | null = null;
  if (input.projectId) {
    const isFieldPic =
      session.user.role === UserRole.FIELD_TEAM ||
      session.user.role === UserRole.KOORDINATOR;
    const project = await prisma.project.findFirst({
      where: {
        id: input.projectId,
        isDeleted: false,
        ...(isFieldPic ? { fieldPicId: session.user.id } : {}),
      },
      select: {
        id: true,
        fieldPicId: true,
        fieldPic: { select: { role: true } },
      },
    });
    if (!project) {
      return actionFailure(
        "Proyek tidak ditemukan, telah diarsipkan, atau bukan proyek penugasan Anda.",
      );
    }
    if (project.fieldPicId && project.fieldPic) {
      projectFieldPic = {
        id: project.fieldPicId,
        role: project.fieldPic.role,
      };
    }
  }

  const pricedItems = items.filter((item) => item.estimatedCost !== undefined && item.estimatedCost !== null);
  let totalAmount: Prisma.Decimal | null = requiresRequestedAmount
    ? new Prisma.Decimal(input.requestedAmount!.toString()).toDecimalPlaces(
        2,
        Prisma.Decimal.ROUND_HALF_UP,
      )
    : null;
  if (pricedItems.length > 0) {
    totalAmount = pricedItems.reduce((sum, item) => {
      if (item.estimatedCost === undefined || item.estimatedCost === null) {
        return sum;
      }
      return sum.plus(
        new Prisma.Decimal(item.quantity.toString()).times(
          item.estimatedCost.toString(),
        ),
      );
    },
      new Prisma.Decimal(0),
    ).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    if (totalAmount?.greaterThan("9999999999999999.99")) {
      return actionFailure("Total estimasi melebihi batas yang dapat disimpan.");
    }
  }

  let ticketNumber = "";
  let createdTicketId = "";
  const isAutoSubmittedSpecial =
    isInternalFundingRequest || isShippingCostRequest;
  const shouldSubmitNow = submitImmediately || isAutoSubmittedSpecial;
  const isMaterialSubmittedDirectly =
    shouldSubmitNow && input.type === TicketType.MATERIAL;
  const isExecutiveCreator =
    session.user.role === UserRole.DIRECTOR ||
    session.user.role === UserRole.DEPUTY_DIRECTOR;
  const isDirectorSelfApproved =
    shouldSubmitNow &&
    !isMaterialSubmittedDirectly &&
    !isAPHRequest &&
    isExecutiveCreator;
  const initialStatus: TicketStatus = !shouldSubmitNow
    ? TicketStatus.DRAFT
    : isMaterialSubmittedDirectly
      ? TicketStatus.PROCESSED_LOGISTIC
      : isAPHRequest || isDirectorSelfApproved
        ? TicketStatus.WAITING_FINANCE_PAYMENT
        : TicketStatus.PENDING_DIRECTOR;
  const initialAuditAction = !shouldSubmitNow
    ? "CREATED"
    : submitImmediately && !isAutoSubmittedSpecial
      ? "SUBMITTED"
      : "CREATED";
  const initialAuditNotes = !shouldSubmitNow
    ? "Draft tiket dibuat."
    : isMaterialSubmittedDirectly
      ? "Tiket material dibuat dan diteruskan langsung ke antrean Logistik (tanpa melewati antrean Direktur)."
      : isAPHRequest
        ? "Permintaan APH diajukan langsung ke antrean pembayaran Keuangan."
        : isInternalFundingRequest
          ? isExecutiveCreator
            ? "Pengajuan reimbursement/kasbon dibuat Direksi dan diteruskan langsung ke Keuangan."
            : "Pengajuan reimbursement/kasbon diajukan untuk persetujuan Direktur."
          : isShippingCostRequest
            ? isExecutiveCreator
              ? "Pengajuan biaya pengiriman dibuat Direksi dan diteruskan langsung ke Keuangan."
              : "Pengajuan biaya pengiriman diajukan untuk persetujuan Direktur."
            : isExecutiveCreator
              ? "Pengajuan dibuat Direksi dan diteruskan langsung ke Keuangan."
              : "Tiket diajukan untuk persetujuan Direktur.";
  const receiptUrls: string[] = [];
  let deliveryReceiptUrl: string | null = null;
  const ticketProjectId = input.projectId?.trim() || null;
  const ticketReceiptContext: AssetUploadContext = {
    projectId: ticketProjectId,
    kind: normalizeFinanceAssetKind(input.proofDocType, "BON"),
    entityType: "Ticket",
    uploadedById: session.user.id,
  };
  const ticketDeliveryContext: AssetUploadContext = {
    projectId: ticketProjectId,
    kind: normalizeFinanceAssetKind(input.deliveryProofDocType, "BON"),
    docType: "RESI_PENGIRIMAN",
    entityType: "Ticket",
    uploadedById: session.user.id,
  };
  try {
    for (const file of receiptFiles) {
      if (file.type === "application/pdf") {
        receiptUrls.push(
          await uploadCloudinaryRawFile(
            file,
            REQUEST_DOCUMENT_CLOUDINARY_FOLDER,
            ["pdf"],
            10 * 1024 * 1024,
            ticketReceiptContext,
          ),
        );
      } else {
        receiptUrls.push(
          (
            await uploadCloudinaryPhoto(
              file,
              REQUEST_DOCUMENT_CLOUDINARY_FOLDER,
              10 * 1024 * 1024,
              ticketReceiptContext,
            )
          ).secureUrl,
        );
      }
    }
    if (deliveryReceiptFile) {
      const extension =
        deliveryReceiptFile.name.split(".").at(-1)?.toLowerCase() ?? "";
      if (extension === "pdf") {
        deliveryReceiptUrl = await uploadCloudinaryRawFile(
          deliveryReceiptFile,
          REQUEST_DOCUMENT_CLOUDINARY_FOLDER,
          ["pdf"],
          10 * 1024 * 1024,
          ticketDeliveryContext,
        );
      } else {
        const mimeTypeByExtension: Record<string, string> = {
          jpg: "image/jpeg",
          jpeg: "image/jpeg",
          png: "image/png",
          webp: "image/webp",
        };
        const normalizedFile =
          deliveryReceiptFile.type === mimeTypeByExtension[extension]
            ? deliveryReceiptFile
            : new File([deliveryReceiptFile], deliveryReceiptFile.name, {
                type: mimeTypeByExtension[extension],
                lastModified: deliveryReceiptFile.lastModified,
              });
        deliveryReceiptUrl = (
          await uploadCloudinaryPhoto(
            normalizedFile,
            REQUEST_DOCUMENT_CLOUDINARY_FOLDER,
            10 * 1024 * 1024,
            ticketDeliveryContext,
          )
        ).secureUrl;
      }
      if (!isTicketRequestReceiptUrl(deliveryReceiptUrl)) {
        throw new Error("URL resi pengiriman yang diunggah tidak valid.");
      }
    }
    if (receiptUrls.some((url) => !isTicketRequestReceiptUrl(url))) {
      throw new Error("URL bukti reimbursement yang diunggah tidak valid.");
    }
    const rentalTransferDest = isRentalTicket
      ? input.transferDestination?.trim() ||
        (operationalRecipient
          ? `${operationalRecipient.bankName} ${operationalRecipient.accountNumber} a/n ${operationalRecipient.name}`
          : null)
      : null;
    await retryTicketNumberTransaction(() =>
      nextTicketNumber(prisma).then((generatedTicketNumber) => {
        ticketNumber = generatedTicketNumber;
        createdTicketId = randomUUID();
        return prisma.$transaction(async (transaction) => {
      await transaction.ticket.create({
        data: {
          id: createdTicketId,
          ticketNumber,
          title: input.title.trim(),
          description: input.description?.trim() || null,
          type: input.type,
          requestCategory,
          ...(isShippingCostRequest
            ? {
                relatedPoIds,
              }
            : {}),
          fieldCategory: input.fieldCategory ?? null,
          requestPaymentMethod: isAPHRequest
            ? input.requestPaymentMethod
            : null,
          requestPaymentDescription: isAPHRequest
            ? input.requestPaymentDescription!.trim()
            : null,
          transferDestination: isAPHRequest
            ? input.transferDestination?.trim() || null
            : rentalTransferDest,
          priority: input.priority,
          status: initialStatus,
          isApprovedByDirector: isDirectorSelfApproved,
          totalAmount:
            totalAmount === null ? null : scaledIntegerFromDecimal(totalAmount),
          requestedAmount: requiresRequestedAmount
            ? input.requestedAmount!
            : null,
          receiptUrls: isInternalFundingRequest ? receiptUrls : [],
          deliveryReceiptUrl,
          paymentProofUrl: null,
          attachmentUrl: input.attachmentUrl?.trim() || null,
          recipientName: requiresRecipientPayment
            ? input.recipientName!.trim()
            : operationalRecipient?.name ?? null,
          bankName: requiresRecipientPayment
            ? input.bankName!.trim()
            : operationalRecipient?.bankName ?? null,
          accountNumber: requiresRecipientPayment
            ? input.accountNumber!.trim()
            : operationalRecipient?.accountNumber ?? null,
          requesterId: session.user.id,
          moverAssigneeId: moverAssignee?.id ?? null,
          projectId: input.projectId || null,
          updatedAt: new Date(),
          items: {
            create: items.map((item) => ({
              id: randomUUID(),
              stockItemId: item.stockItemId ?? null,
              itemName: item.itemName,
              quantity: item.quantity,
              unit: item.unit,
              estimatedCost:
                item.estimatedCost === undefined || item.estimatedCost === null
                  ? null
                  : scaledIntegerFromDecimal(item.estimatedCost),
              categoryHint: item.categoryHint,
              materialContractId: item.materialContractId ?? null,
              expectedDeliveryDate: item.expectedDeliveryDate
                ? new Date(`${item.expectedDeliveryDate}T00:00:00.000Z`)
                : null,
            })),
          },
          auditLogs: {
            create: {
              id: randomUUID(),
              userId: session.user.id,
              action: initialAuditAction,
              notes: initialAuditNotes,
            },
          },
        },
      });
      if (isMaterialSubmittedDirectly) {
        await sendNotification({
          roleTarget: UserRole.LOGISTICS,
          title: "Tiket Material Baru - Proses Logistik",
          message: `${ticketNumber} · ${input.title.trim()} diteruskan langsung ke antrean Logistik.`,
          actionUrl: `/apps/logistics?tab=tickets&openSheet=${encodeURIComponent(createdTicketId)}`,
          type: NotificationType.APPROVAL,
          database: transaction,
        });
        await sendNotification({
          roleTarget: UserRole.KOORDINATOR,
          title: "Permintaan Material Baru",
          message: `${ticketNumber} · ${input.title.trim()} telah diteruskan ke Logistik.`,
          actionUrl: `/apps/tickets?openSheet=${encodeURIComponent(createdTicketId)}`,
          type: NotificationType.INFO,
          database: transaction,
        });
        if (
          projectFieldPic &&
          projectFieldPic.id !== session.user.id &&
          projectFieldPic.role !== UserRole.KOORDINATOR
        ) {
          await sendNotification({
            userId: projectFieldPic.id,
            title: "Permintaan Material Proyek Baru",
            message: `${ticketNumber} · ${input.title.trim()} telah diteruskan ke Logistik.`,
            actionUrl: `/apps/tickets?openSheet=${encodeURIComponent(createdTicketId)}`,
            type: NotificationType.INFO,
            database: transaction,
          });
        }
      } else if (shouldSubmitNow) {
        if (isAPHRequest) {
          if (session.user.role !== UserRole.FINANCE) {
            await sendNotification({
              roleTarget: UserRole.FINANCE,
              title: "Permintaan APH Menunggu Pembayaran",
              message: `${ticketNumber} · ${input.title.trim()} menunggu pembayaran Keuangan.`,
              actionUrl: `/apps/finance?tab=payments&openSheet=${encodeURIComponent(createdTicketId)}`,
              type: NotificationType.APPROVAL,
              database: transaction,
            });
          }
        } else if (isDirectorSelfApproved) {
          await sendNotification({
            roleTarget: UserRole.FINANCE,
            title: isShippingCostRequest
              ? "Biaya Pengiriman Menunggu Pembayaran"
              : isRentalTicket
                ? "Pengajuan Sewa Menunggu Pembayaran"
                : "Pengajuan Disetujui - Menunggu Pembayaran",
            message: `${ticketNumber} · ${input.title.trim()} telah disetujui Direktur dan menunggu pembayaran Keuangan.`,
            actionUrl: `/apps/finance?tab=payments&openSheet=${encodeURIComponent(createdTicketId)}`,
            type: NotificationType.APPROVAL,
            database: transaction,
          });
        } else {
          await sendNotification({
            roleTarget: [UserRole.DIRECTOR, UserRole.DEPUTY_DIRECTOR],
            title: isShippingCostRequest
              ? "Biaya Pengiriman Menunggu Persetujuan"
              : isInternalFundingRequest
                ? "Pengajuan Internal Menunggu Persetujuan"
                : "Tiket Menunggu Persetujuan",
            message: `${ticketNumber} · ${input.title.trim()} menunggu persetujuan Direktur.`,
            actionUrl: `/apps/approvals?tab=direct-purchase&openSheet=${encodeURIComponent(createdTicketId)}`,
            type: NotificationType.APPROVAL,
            database: transaction,
          });
        }
      }
        }, { maxWait: 30000, timeout: 60000 });
      }),
    );
    if (isRentalTicket && resolvedRentalTicketType && normalizedRentalDetails && createdTicketId) {
      await connectToMongoDB();
      await Ticket.updateOne(
        { _id: createdTicketId },
        {
          $set: {
            ticketType: resolvedRentalTicketType,
            rentalDetails: normalizedRentalDetails,
          },
        },
      );
    }
  } catch (error) {
    await Promise.all(
      [
        ...receiptUrls,
        ...(deliveryReceiptUrl ? [deliveryReceiptUrl] : []),
      ].map(async (url) => {
        try {
          if (url.includes("/raw/upload/")) {
            await removeCloudinaryRawFile(url);
          } else {
            await removeCloudinaryPhoto(url);
          }
        } catch (cleanupError) {
          console.error("Removing unattached reimbursement receipt failed:", cleanupError);
        }
      }),
    );
    if (isTicketNumberConflict(error)) {
      return actionFailure("Nomor tiket bentrok. Silakan coba kembali.");
    }
    if (
      error instanceof CloudinaryPhotoValidationError ||
      error instanceof CloudinaryRawFileValidationError
    ) {
      return actionFailure(error.message);
    }
    console.error("Ticket creation failed:", error);
    return actionFailure("Tiket gagal dibuat. Silakan coba kembali.");
  }

  if (moverAssignee) {
    try {
      await sendPushNotification(moverAssignee.id, {
        title: "Tiket baru ditugaskan kepada Anda",
        body: `${ticketNumber} · ${input.title.trim()}`,
        url: "/apps/tickets",
      });
    } catch (error) {
      console.error("New ticket push notification failed:", error);
    }
  }

  revalidatePath("/apps/tickets");
  revalidatePath("/apps/logistics");
  revalidatePath("/apps/project");
  revalidatePath("/apps/projects");
  revalidatePath("/apps/approvals");
  revalidatePath("/apps/finance");
  return {
    success: true,
    ticketId: createdTicketId,
    ticketNumber,
    message: isMaterialSubmittedDirectly
      ? "Tiket material berhasil dibuat dan diteruskan langsung ke Logistik."
      : shouldSubmitNow
        ? isDirectorSelfApproved
          ? isShippingCostRequest
            ? "Pengajuan pengiriman berhasil dibuat dan siap diproses Keuangan."
            : "Pengajuan berhasil dibuat dan siap diproses Keuangan."
          : isAPHRequest
            ? "Permintaan APH berhasil diteruskan langsung ke Keuangan."
            : "Pengajuan berhasil dikirim ke Direktur untuk persetujuan."
        : "Draft tiket berhasil dibuat.",
  };
}

export async function getShippingDocumentOptions(): Promise<
  | { success: true; options: ShippingDocumentOptions }
  | { success: false; message: string }
> {
  const session = await auth();
  if (!session?.user?.id || !canOperateLogisticsActions(session.user.role)) {
    return {
      success: false,
      message: "Pilihan PO hanya tersedia untuk Logistik atau pimpinan berwenang.",
    };
  }

  const purchaseOrders = await prisma.purchaseOrder.findMany({
    orderBy: { createdAt: "desc" },
    take: 100,
    select: {
      id: true,
      poNumber: true,
      vendorName: true,
      status: true,
      deliveryOrders: {
        orderBy: { createdAt: "desc" },
        select: {
          doNumber: true,
          publicCode: true,
        },
      },
    },
  });

  return {
    success: true,
    options: { purchaseOrders },
  };
}

function isExecutiveRole(role?: UserRole | string | null): boolean {
  return role === UserRole.DIRECTOR || role === UserRole.DEPUTY_DIRECTOR;
}

function getExecutiveRoleLabel(role?: UserRole | string | null): string {
  return role === UserRole.DEPUTY_DIRECTOR ? "Wakil Direktur" : "Direktur";
}

function parseEstimatedCostToBigInt(
  rawCost: number | string | null | undefined,
): bigint | null {
  if (rawCost === null || rawCost === undefined || rawCost === "") {
    return null;
  }
  const num = typeof rawCost === "number" ? rawCost : Number(String(rawCost).replace(/[^\d.-]/g, ""));
  if (!Number.isFinite(num) || num <= 0) {
    return null;
  }
  return scaledIntegerFromDecimal(
    new Prisma.Decimal(num.toString()).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
  );
}

function parseOptionalDeliveryDate(
  rawDate: string | null | undefined,
): Date | null {
  if (!rawDate || typeof rawDate !== "string" || !rawDate.trim()) {
    return null;
  }
  try {
    const parsed = new Date(`${rawDate.trim().slice(0, 10)}T00:00:00.000Z`);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  } catch {
    return null;
  }
}

async function checkTicketProcessedByFinanceMongo(
  ticketDoc: {
    status?: string | null;
    paymentProofUrl?: string | null;
    transferReceiptUrl?: string | null;
    purchaseReceiptUrl?: string | null;
  },
  ticketId: string,
): Promise<boolean> {
  if (
    ticketDoc.status === TicketStatus.PROCESSED_FINANCE ||
    ticketDoc.status === TicketStatus.COMPLETED
  ) {
    return true;
  }
  if (
    Boolean(
      ticketDoc.paymentProofUrl ||
        ticketDoc.transferReceiptUrl ||
        ticketDoc.purchaseReceiptUrl,
    )
  ) {
    return true;
  }

  const [
    directPaymentExists,
    linkedPOs,
    linkedDirectPurchases,
    billedMaterialDeliveryExists,
    financeAuditExists,
  ] = await Promise.all([
    PaymentTransaction.exists({
      ticketId,
      status: { $ne: "CANCELLED" },
    }),
    PurchaseOrder.find({ ticketId })
      .select({ _id: 1, paidAt: 1, status: 1 })
      .lean(),
    DirectStockPurchase.find({ ticketId })
      .select({ _id: 1, paidAt: 1, status: 1 })
      .lean(),
    MaterialDelivery.exists({
      ticketId,
      billingStatus: "BILLED",
    }),
    TicketAuditLog.exists({
      ticketId,
      action: {
        $in: [
          "FINANCE_PAYMENT_COMPLETED",
          "FINANCE_PAYMENT_PARTIAL",
          "DIRECT_PURCHASE_PAYMENT",
        ],
      },
    }),
  ]);

  if (directPaymentExists || billedMaterialDeliveryExists || financeAuditExists) {
    return true;
  }

  if (
    linkedPOs.some((po) => Boolean(po.paidAt))
  ) {
    return true;
  }

  if (
    linkedDirectPurchases.some(
      (dp: { paidAt?: Date | null; status?: string | null }) =>
        Boolean(dp.paidAt) || dp.status === "RECEIVED",
    )
  ) {
    return true;
  }

  const poIds = linkedPOs.map((po) => String(po._id));
  const dpIds = linkedDirectPurchases.map((dp) => String(dp._id));
  if (poIds.length > 0 || dpIds.length > 0) {
    const indirectPaidExists = await PaymentTransaction.exists({
      status: PaymentStatus.PAID,
      $or: [
        ...(poIds.length > 0 ? [{ poId: { $in: poIds } }] : []),
        ...(dpIds.length > 0
          ? [{ directStockPurchaseId: { $in: dpIds } }]
          : []),
      ],
    });
    if (indirectPaidExists) {
      return true;
    }
  }

  return false;
}

async function recalculateTicketTotalAndStatusMongo(
  ticketId: string,
): Promise<void> {
  const allItems = await TicketItem.find({ ticketId }).lean();
  const hasEstimatedCost = allItems.some(
    (item) => item.estimatedCost !== null && item.estimatedCost !== undefined,
  );

  let totalAmountBigInt: bigint | null = null;
  if (hasEstimatedCost) {
    const totalDecimal = allItems
      .reduce((total, item) => {
        if (item.estimatedCost === null || item.estimatedCost === undefined) {
          return total;
        }
        return total.plus(
          decimalFromScaledInteger(BigInt(item.estimatedCost)).times(
            String(item.quantity ?? 0),
          ),
        );
      }, new Prisma.Decimal(0))
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    totalAmountBigInt = scaledIntegerFromDecimal(totalDecimal);
  }

  const fulfillmentStatus =
    allItems.length === 0
      ? "PENDING"
      : allItems.every(
            (item) =>
              item.status === FulfillmentStatus.PROCESSED_TO_DO ||
              item.status === FulfillmentStatus.PROCESSED_TO_PO,
          )
        ? "COMPLETED"
        : allItems.some((item) => item.status !== FulfillmentStatus.PENDING)
          ? "PARTIALLY_FULFILLED"
          : "PENDING";

  await Ticket.updateOne(
    { _id: ticketId },
    {
      $set: {
        ...(hasEstimatedCost ? { totalAmount: totalAmountBigInt } : {}),
        fulfillmentStatus,
        updatedAt: new Date(),
      },
    },
  );
}

function revalidateTicketMutationPaths() {
  revalidatePath("/apps/tickets");
  revalidatePath("/apps/logistics");
  revalidatePath("/apps/approvals");
  revalidatePath("/apps/projects");
  revalidatePath("/apps/project");
}

export async function updateTicketDetails(
  ticketId: string,
  input: {
    title: string;
    description: string;
    priority: TicketPriority;
    items?: Array<{
      id: string;
      stockItemId?: string | null;
      itemName: string;
      quantity: number;
      unit: string;
      estimatedCost?: number | string | null;
      categoryHint?: TicketCategoryHint;
      expectedDeliveryDate?: string | null;
    }>;
  },
): Promise<TicketActionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return actionFailure("Anda tidak memiliki izin untuk mengedit tiket.");
  }
  if (
    typeof ticketId !== "string" ||
    !ticketId ||
    !input ||
    typeof input.title !== "string" ||
    input.title.trim().length < 3 ||
    input.title.trim().length > 160 ||
    typeof input.description !== "string" ||
    input.description.length > 5000 ||
    !isTicketPriority(input.priority) ||
    (input.items !== undefined &&
      (!Array.isArray(input.items) ||
        input.items.length > 100 ||
        input.items.some(
          (item) =>
            !item ||
            typeof item.id !== "string" ||
            item.id.length === 0 ||
            item.id.length > 64 ||
            typeof item.itemName !== "string" ||
            item.itemName.trim().length < 1 ||
            item.itemName.trim().length > 160 ||
            typeof item.unit !== "string" ||
            item.unit.trim().length < 1 ||
            item.unit.trim().length > 32 ||
            typeof item.quantity !== "number" ||
            !Number.isFinite(item.quantity) ||
            item.quantity <= 0 ||
            item.quantity > 1_000_000_000,
        ) ||
        new Set(input.items.map((item) => item.id)).size !== input.items.length))
  ) {
    return actionFailure("Data tiket tidak valid.");
  }

  try {
    await connectToMongoDB();
    const ticket = await Ticket.findOne({ _id: ticketId }).lean();
    if (!ticket) {
      return actionFailure("Tiket tidak ditemukan.");
    }

    const isExecutive = isExecutiveRole(session.user.role);
    const isRequester = String(ticket.requesterId) === session.user.id;
    if (!isExecutive && !isRequester) {
      return actionFailure("Anda tidak memiliki izin untuk mengedit tiket ini.");
    }

    const isProcessedByFinance = await checkTicketProcessedByFinanceMongo(
      ticket,
      ticketId,
    );
    if (isProcessedByFinance) {
      return actionFailure(
        "Tiket sudah diproses oleh bagian Keuangan sehingga tidak dapat dilakukan perubahan atau penghapusan.",
      );
    }

    if (!isExecutive) {
      if (ticket.status !== TicketStatus.DRAFT) {
        return actionFailure(
          "Pemohon hanya dapat mengedit tiket saat masih berstatus Draft.",
        );
      }
      const previousEdits = await TicketAuditLog.countDocuments({
        ticketId,
        userId: session.user.id,
        action: { $in: ["UPDATED", "REQUESTER_EDITED"] },
      });
      if (previousEdits > 0) {
        return actionFailure("Pemohon hanya dapat mengedit tiket satu kali.");
      }
    }

    const [existingItems, materialDeliveries] = await Promise.all([
      TicketItem.find({ ticketId }).lean(),
      MaterialDelivery.find({ ticketId })
        .select({ contractId: 1, quantityReceived: 1 })
        .lean(),
    ]);

    const deliveredByContract = new Map<string, number>();
    for (const delivery of materialDeliveries) {
      if (!delivery.contractId) continue;
      deliveredByContract.set(
        String(delivery.contractId),
        roundMaterialNumber(
          (deliveredByContract.get(String(delivery.contractId)) ?? 0) +
            Number(delivery.quantityReceived ?? 0),
          2,
        ),
      );
    }

    const currentItems = new Map(
      existingItems.map((item) => [String(item._id), item]),
    );
    const submittedItems = input.items;
    const keptIds = new Set(submittedItems?.map((item) => item.id) ?? []);

    if (submittedItems !== undefined) {
      if (existingItems.length > 0 && submittedItems.length === 0) {
        return actionFailure("Tiket harus memiliki setidaknya satu item.");
      }

      const requestedByContractAfter = new Map<string, number>();
      for (const item of submittedItems) {
        const isNewItem = item.id.startsWith("new-");
        const current = isNewItem ? undefined : currentItems.get(item.id);
        if (!isNewItem && !current) {
          return actionFailure(
            "Rincian item tiket tidak valid. Muat ulang halaman.",
          );
        }
        if (current) {
          if (
            !isExecutive &&
            (current.poItemId || current.doItemId) &&
            (item.itemName.trim() !== current.itemName ||
              item.unit.trim() !== current.unit ||
              item.quantity !== current.quantity)
          ) {
            return actionFailure(
              "Item yang sudah terhubung ke PO atau Surat Jalan tidak dapat diubah atau dihapus.",
            );
          }
          if (
            current.categoryHint === TicketCategoryHint.CONTRACT &&
            (item.itemName.trim() !== current.itemName ||
              item.unit.trim() !== current.unit)
          ) {
            return actionFailure(
              "Nama dan satuan item Kontrak Material Alam mengikuti kontrak aktif dan tidak dapat diubah bebas.",
            );
          }
          if (
            current.categoryHint === TicketCategoryHint.CONTRACT &&
            current.materialContractId
          ) {
            const cId = String(current.materialContractId);
            requestedByContractAfter.set(
              cId,
              roundMaterialNumber(
                (requestedByContractAfter.get(cId) ?? 0) + item.quantity,
                2,
              ),
            );
          }
        }
      }

      if (
        existingItems.some((item) => {
          const idStr = String(item._id);
          if (keptIds.has(idStr)) return false;
          if (!isExecutive && (item.poItemId || item.doItemId)) return true;
          if (
            item.categoryHint === TicketCategoryHint.CONTRACT &&
            item.materialContractId &&
            (deliveredByContract.get(String(item.materialContractId)) ?? 0) > 0
          ) {
            return true;
          }
          return false;
        })
      ) {
        return actionFailure(
          "Item yang sudah memiliki pengiriman kontrak tidak dapat dihapus.",
        );
      }

      for (const [contractId, deliveredQty] of deliveredByContract) {
        if (
          deliveredQty > 0 &&
          (requestedByContractAfter.get(contractId) ?? 0) < deliveredQty
        ) {
          return actionFailure(
            "Jumlah item kontrak tidak dapat lebih kecil dari volume Surat Jalan yang sudah diterima.",
          );
        }
      }
    }

    await Ticket.updateOne(
      { _id: ticketId },
      {
        $set: {
          title: input.title.trim(),
          description: input.description.trim() || null,
          priority: input.priority,
          updatedAt: new Date(),
        },
      },
    );

    if (submittedItems !== undefined) {
      for (const item of submittedItems) {
        const isNewItem = item.id.startsWith("new-");
        if (isNewItem) {
          let resolvedCost = parseEstimatedCostToBigInt(item.estimatedCost);
          let resolvedStockItemId = item.stockItemId || null;
          if (resolvedStockItemId && resolvedCost === null) {
            const stockDoc = await StockItem.findOne({
              _id: resolvedStockItemId,
            })
              .select({ unitPrice: 1 })
              .lean();
            if (stockDoc?.unitPrice !== undefined && stockDoc?.unitPrice !== null) {
              resolvedCost = BigInt(stockDoc.unitPrice);
            }
          }
          const validCategoryHint =
            item.categoryHint === TicketCategoryHint.PURCHASE ||
            item.categoryHint === TicketCategoryHint.CONTRACT
              ? item.categoryHint
              : TicketCategoryHint.WAREHOUSE;
          await TicketItem.create({
            _id: randomUUID(),
            ticketId,
            stockItemId: resolvedStockItemId,
            itemName: item.itemName.trim(),
            quantity: item.quantity,
            unit: item.unit.trim(),
            estimatedCost: resolvedCost,
            categoryHint: validCategoryHint,
            expectedDeliveryDate: parseOptionalDeliveryDate(
              item.expectedDeliveryDate,
            ),
            status: FulfillmentStatus.PENDING,
            poItemId: null,
            doItemId: null,
            materialContractId: null,
          });
          continue;
        }

        const current = currentItems.get(item.id);
        if (!current) continue;

        const updateFields: Record<string, unknown> = {
          itemName: item.itemName.trim(),
          quantity: item.quantity,
          unit: item.unit.trim(),
        };
        if (item.stockItemId !== undefined) {
          updateFields.stockItemId = item.stockItemId || null;
        }
        if (item.estimatedCost !== undefined) {
          updateFields.estimatedCost = parseEstimatedCostToBigInt(
            item.estimatedCost,
          );
        }
        if (
          item.categoryHint &&
          current.categoryHint !== TicketCategoryHint.CONTRACT
        ) {
          updateFields.categoryHint = item.categoryHint;
        }
        if (item.expectedDeliveryDate !== undefined) {
          updateFields.expectedDeliveryDate = parseOptionalDeliveryDate(
            item.expectedDeliveryDate,
          );
        }

        await TicketItem.updateOne(
          { _id: item.id, ticketId },
          { $set: updateFields },
        );

        if (current.poItemId && isExecutive) {
          await POItem.updateOne(
            { _id: String(current.poItemId) },
            {
              $set: {
                itemName: item.itemName.trim(),
                quantity: item.quantity,
                unit: item.unit.trim(),
              },
            },
          );
        }
      }

      const removedItems = existingItems.filter(
        (item) => !keptIds.has(String(item._id)),
      );
      for (const removed of removedItems) {
        await TicketItem.deleteOne({ _id: String(removed._id), ticketId });
        if (removed.poItemId && isExecutive) {
          await POItem.deleteOne({ _id: String(removed.poItemId) });
        }
      }

      await recalculateTicketTotalAndStatusMongo(ticketId);
    }

    await TicketAuditLog.create({
      _id: randomUUID(),
      ticketId,
      userId: session.user.id,
      action: isExecutive ? "UPDATED" : "REQUESTER_EDITED",
      notes: isExecutive
        ? `Informasi tiket dan rincian item diperbarui oleh ${getExecutiveRoleLabel(session.user.role)}.`
        : "Informasi tiket dan rincian item diperbarui.",
      createdAt: new Date(),
    });
  } catch (error) {
    console.error("Ticket update failed:", error);
    return actionFailure("Tiket gagal diperbarui. Silakan coba kembali.");
  }

  revalidateTicketMutationPaths();
  return { success: true, message: "Tiket berhasil diperbarui." };
}

export async function addTicketItemByExecutive(
  ticketId: string,
  input: {
    stockItemId?: string | null;
    itemName: string;
    quantity: number;
    unit: string;
    estimatedCost?: number | string | null;
    categoryHint?: TicketCategoryHint;
    expectedDeliveryDate?: string | null;
  },
): Promise<TicketActionResult> {
  const session = await auth();
  if (!session?.user?.id || !isExecutiveRole(session.user.role)) {
    return actionFailure(
      "Hanya Direktur atau Wakil Direktur yang dapat menambahkan barang ke tiket.",
    );
  }
  if (
    typeof ticketId !== "string" ||
    !ticketId ||
    !input ||
    typeof input.itemName !== "string" ||
    input.itemName.trim().length < 1 ||
    input.itemName.trim().length > 160 ||
    typeof input.unit !== "string" ||
    input.unit.trim().length < 1 ||
    input.unit.trim().length > 32 ||
    typeof input.quantity !== "number" ||
    !Number.isFinite(input.quantity) ||
    input.quantity <= 0 ||
    input.quantity > 1_000_000_000
  ) {
    return actionFailure("Data barang yang ditambahkan tidak valid.");
  }

  try {
    await connectToMongoDB();
    const ticket = await Ticket.findOne({ _id: ticketId }).lean();
    if (!ticket) {
      return actionFailure("Tiket tidak ditemukan.");
    }

    const isProcessedByFinance = await checkTicketProcessedByFinanceMongo(
      ticket,
      ticketId,
    );
    if (isProcessedByFinance) {
      return actionFailure(
        "Tiket sudah diproses oleh bagian Keuangan sehingga tidak dapat ditambahkan barang baru.",
      );
    }

    let resolvedCost = parseEstimatedCostToBigInt(input.estimatedCost);
    let resolvedStockItemId = input.stockItemId?.trim() || null;
    if (resolvedStockItemId && resolvedCost === null) {
      const stockDoc = await StockItem.findOne({ _id: resolvedStockItemId })
        .select({ unitPrice: 1 })
        .lean();
      if (stockDoc?.unitPrice !== undefined && stockDoc?.unitPrice !== null) {
        resolvedCost = BigInt(stockDoc.unitPrice);
      }
    }

    const validCategoryHint =
      input.categoryHint === TicketCategoryHint.PURCHASE ||
      input.categoryHint === TicketCategoryHint.CONTRACT
        ? input.categoryHint
        : TicketCategoryHint.WAREHOUSE;

    await TicketItem.create({
      _id: randomUUID(),
      ticketId,
      stockItemId: resolvedStockItemId,
      itemName: input.itemName.trim(),
      quantity: input.quantity,
      unit: input.unit.trim(),
      estimatedCost: resolvedCost,
      categoryHint: validCategoryHint,
      expectedDeliveryDate: parseOptionalDeliveryDate(
        input.expectedDeliveryDate,
      ),
      status: FulfillmentStatus.PENDING,
      poItemId: null,
      doItemId: null,
      materialContractId: null,
    });

    await recalculateTicketTotalAndStatusMongo(ticketId);

    const roleLabel = getExecutiveRoleLabel(session.user.role);
    await TicketAuditLog.create({
      _id: randomUUID(),
      ticketId,
      userId: session.user.id,
      action: "UPDATED",
      notes: `Menambahkan barang baru: ${input.itemName.trim()} (${input.quantity} ${input.unit.trim()}) oleh ${roleLabel}.`,
      createdAt: new Date(),
    });
  } catch (error) {
    console.error("Add ticket item failed:", error);
    return actionFailure("Gagal menambahkan barang ke tiket. Silakan coba kembali.");
  }

  revalidateTicketMutationPaths();
  return {
    success: true,
    message: `Barang "${input.itemName.trim()}" berhasil ditambahkan ke tiket.`,
  };
}

export async function updateTicketItemByExecutive(
  ticketId: string,
  itemId: string,
  input: {
    stockItemId?: string | null;
    itemName: string;
    quantity: number;
    unit: string;
    estimatedCost?: number | string | null;
    categoryHint?: TicketCategoryHint;
    expectedDeliveryDate?: string | null;
  },
): Promise<TicketActionResult> {
  const session = await auth();
  if (!session?.user?.id || !isExecutiveRole(session.user.role)) {
    return actionFailure(
      "Hanya Direktur atau Wakil Direktur yang dapat mengubah rincian barang.",
    );
  }
  if (
    typeof ticketId !== "string" ||
    !ticketId ||
    typeof itemId !== "string" ||
    !itemId ||
    !input ||
    typeof input.itemName !== "string" ||
    input.itemName.trim().length < 1 ||
    input.itemName.trim().length > 160 ||
    typeof input.unit !== "string" ||
    input.unit.trim().length < 1 ||
    input.unit.trim().length > 32 ||
    typeof input.quantity !== "number" ||
    !Number.isFinite(input.quantity) ||
    input.quantity <= 0 ||
    input.quantity > 1_000_000_000
  ) {
    return actionFailure("Data barang yang diubah tidak valid.");
  }

  try {
    await connectToMongoDB();
    const [ticket, currentItem] = await Promise.all([
      Ticket.findOne({ _id: ticketId }).lean(),
      TicketItem.findOne({ _id: itemId, ticketId }).lean(),
    ]);
    if (!ticket) {
      return actionFailure("Tiket tidak ditemukan.");
    }
    if (!currentItem) {
      return actionFailure("Barang pada tiket tidak ditemukan.");
    }

    const isProcessedByFinance = await checkTicketProcessedByFinanceMongo(
      ticket,
      ticketId,
    );
    if (isProcessedByFinance) {
      return actionFailure(
        "Tiket sudah diproses oleh bagian Keuangan sehingga rincian barang tidak dapat diubah.",
      );
    }

    if (
      currentItem.categoryHint === TicketCategoryHint.CONTRACT &&
      currentItem.materialContractId
    ) {
      const deliveries = await MaterialDelivery.find({
        ticketId,
        contractId: String(currentItem.materialContractId),
      })
        .select({ quantityReceived: 1 })
        .lean();
      const deliveredQty = deliveries.reduce(
        (sum, d) => sum + Number(d.quantityReceived ?? 0),
        0,
      );
      if (deliveredQty > 0 && input.quantity < deliveredQty) {
        return actionFailure(
          `Jumlah item kontrak tidak dapat lebih kecil dari volume Surat Jalan yang sudah diterima (${deliveredQty} ${currentItem.unit}).`,
        );
      }
    }

    const resolvedCost = parseEstimatedCostToBigInt(input.estimatedCost);
    const updateFields: Record<string, unknown> = {
      itemName:
        currentItem.categoryHint === TicketCategoryHint.CONTRACT
          ? currentItem.itemName
          : input.itemName.trim(),
      quantity: input.quantity,
      unit:
        currentItem.categoryHint === TicketCategoryHint.CONTRACT
          ? currentItem.unit
          : input.unit.trim(),
      estimatedCost: resolvedCost,
      expectedDeliveryDate: parseOptionalDeliveryDate(
        input.expectedDeliveryDate,
      ),
    };
    if (input.stockItemId !== undefined) {
      updateFields.stockItemId = input.stockItemId?.trim() || null;
    }
    if (
      input.categoryHint &&
      currentItem.categoryHint !== TicketCategoryHint.CONTRACT
    ) {
      updateFields.categoryHint = input.categoryHint;
    }

    await TicketItem.updateOne(
      { _id: itemId, ticketId },
      { $set: updateFields },
    );

    if (currentItem.poItemId) {
      await POItem.updateOne(
        { _id: String(currentItem.poItemId) },
        {
          $set: {
            itemName: String(updateFields.itemName),
            quantity: input.quantity,
            unit: String(updateFields.unit),
          },
        },
      );
    }

    await recalculateTicketTotalAndStatusMongo(ticketId);

    const roleLabel = getExecutiveRoleLabel(session.user.role);
    await TicketAuditLog.create({
      _id: randomUUID(),
      ticketId,
      userId: session.user.id,
      action: "UPDATED",
      notes: `Memperbarui barang "${String(updateFields.itemName)}" (${input.quantity} ${String(updateFields.unit)}) oleh ${roleLabel}.`,
      createdAt: new Date(),
    });
  } catch (error) {
    console.error("Update ticket item failed:", error);
    return actionFailure("Gagal memperbarui barang pada tiket. Silakan coba kembali.");
  }

  revalidateTicketMutationPaths();
  return {
    success: true,
    message: `Barang "${input.itemName.trim()}" berhasil diperbarui.`,
  };
}

export async function deleteTicketItemByExecutive(
  ticketId: string,
  itemId: string,
): Promise<TicketActionResult> {
  const session = await auth();
  if (!session?.user?.id || !isExecutiveRole(session.user.role)) {
    return actionFailure(
      "Hanya Direktur atau Wakil Direktur yang dapat menghapus barang pada tiket.",
    );
  }
  if (
    typeof ticketId !== "string" ||
    !ticketId ||
    typeof itemId !== "string" ||
    !itemId
  ) {
    return actionFailure("Parameter barang tidak valid.");
  }

  try {
    await connectToMongoDB();
    const [ticket, currentItem, itemCount] = await Promise.all([
      Ticket.findOne({ _id: ticketId }).lean(),
      TicketItem.findOne({ _id: itemId, ticketId }).lean(),
      TicketItem.countDocuments({ ticketId }),
    ]);
    if (!ticket) {
      return actionFailure("Tiket tidak ditemukan.");
    }
    if (!currentItem) {
      return actionFailure("Barang pada tiket tidak ditemukan.");
    }

    const isProcessedByFinance = await checkTicketProcessedByFinanceMongo(
      ticket,
      ticketId,
    );
    if (isProcessedByFinance) {
      return actionFailure(
        "Tiket sudah diproses oleh bagian Keuangan sehingga barang tidak dapat dihapus.",
      );
    }

    if (itemCount <= 1) {
      return actionFailure(
        "Tiket harus memiliki minimal 1 barang. Gunakan tombol 'Hapus Tiket' jika ingin menghapus seluruh tiket.",
      );
    }

    if (
      currentItem.categoryHint === TicketCategoryHint.CONTRACT &&
      currentItem.materialContractId
    ) {
      const hasContractDelivery = await MaterialDelivery.exists({
        ticketId,
        contractId: String(currentItem.materialContractId),
      });
      if (hasContractDelivery) {
        return actionFailure(
          "Barang Kontrak Material Alam yang sudah memiliki Surat Jalan (DO) tidak dapat dihapus.",
        );
      }
    }

    await TicketItem.deleteOne({ _id: itemId, ticketId });
    if (currentItem.poItemId) {
      await POItem.deleteOne({ _id: String(currentItem.poItemId) });
    }

    await recalculateTicketTotalAndStatusMongo(ticketId);

    const roleLabel = getExecutiveRoleLabel(session.user.role);
    await TicketAuditLog.create({
      _id: randomUUID(),
      ticketId,
      userId: session.user.id,
      action: "UPDATED",
      notes: `Menghapus barang "${currentItem.itemName}" (${currentItem.quantity} ${currentItem.unit}) dari tiket oleh ${roleLabel}.`,
      createdAt: new Date(),
    });
  } catch (error) {
    console.error("Delete ticket item failed:", error);
    return actionFailure("Gagal menghapus barang dari tiket. Silakan coba kembali.");
  }

  revalidateTicketMutationPaths();
  return {
    success: true,
    message: "Barang berhasil dihapus dari tiket.",
  };
}

export async function deleteTicket(
  ticketId: string,
): Promise<TicketActionResult> {
  const session = await auth();
  if (!session?.user?.id || !isExecutiveRole(session.user.role)) {
    return actionFailure(
      "Hanya Direktur atau Wakil Direktur yang memiliki izin untuk menghapus tiket.",
    );
  }
  if (typeof ticketId !== "string" || !ticketId) {
    return actionFailure("Nomor tiket tidak valid.");
  }

  try {
    await connectToMongoDB();
    const ticket = await Ticket.findOne({ _id: ticketId }).lean();
    if (!ticket) {
      return actionFailure("Tiket tidak ditemukan.");
    }

    const isProcessedByFinance = await checkTicketProcessedByFinanceMongo(
      ticket,
      ticketId,
    );
    if (isProcessedByFinance) {
      return actionFailure(
        "Tiket sudah diproses oleh bagian Keuangan sehingga tidak dapat dihapus.",
      );
    }

    const ticketUrlsToCheck = new Set<string>();
    const addTicketUrl = (value: unknown) => {
      if (typeof value === "string" && value.trim()) {
        ticketUrlsToCheck.add(value.trim());
      }
    };
    addTicketUrl(ticket.attachmentUrl);
    addTicketUrl(ticket.paymentProofUrl);
    addTicketUrl(ticket.purchaseReceiptUrl);
    addTicketUrl(ticket.transferReceiptUrl);
    addTicketUrl(ticket.deliveryReceiptUrl);
    addTicketUrl(ticket.deliveryOrderReceiptUrl);
    if (Array.isArray(ticket.receiptUrls)) {
      for (const receiptUrl of ticket.receiptUrls) {
        addTicketUrl(receiptUrl);
      }
    }

    await Promise.all([
      OperationalDocument.deleteMany({ ticketId }),
      TicketItem.deleteMany({ ticketId }),
      TicketAuditLog.deleteMany({ ticketId }),
      PurchaseOrder.updateMany({ ticketId }, { $set: { ticketId: null } }),
      DirectStockPurchase.updateMany({ ticketId }, { $set: { ticketId: null } }),
      DeliveryOrder.updateMany({ ticketId }, { $set: { ticketId: null } }),
    ]);

    const result = await Ticket.deleteOne({ _id: ticketId });
    if (result.deletedCount !== 1) {
      return actionFailure("Tiket tidak ditemukan.");
    }

    for (const url of ticketUrlsToCheck) {
      try {
        const stillReferenced = await isAssetUrlReferencedInDb(url);
        if (!stillReferenced) {
          if (url.includes("/raw/upload/")) {
            await removeCloudinaryRawFile(url);
          } else {
            await removeTicketReceipt(url);
          }
        }
      } catch (cleanupError) {
        console.error("Cleaning up deleted ticket attachment failed:", cleanupError);
      }
    }
  } catch (error) {
    console.error("Ticket deletion failed:", error);
    return actionFailure("Tiket gagal dihapus. Silakan coba kembali.");
  }

  revalidateTicketMutationPaths();
  return { success: true, message: "Tiket berhasil dihapus." };
}

export async function submitTicket(
  ticketId: string,
): Promise<TicketActionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return actionFailure("Silakan masuk sebelum mengajukan tiket.");
  }
  const ticket = await prisma.ticket.findUnique({
    where: { id: ticketId },
    select: {
      type: true,
      title: true,
      ticketNumber: true,
      requesterId: true,
      requestCategory: true,
      requester: { select: { role: true } },
      project: {
        select: {
          fieldPicId: true,
          fieldPic: { select: { role: true } },
        },
      },
    },
  });
  if (!ticket || ticket.requesterId !== session.user.id) {
    return actionFailure("Tiket tidak ditemukan atau bukan milik Anda.");
  }
  const isMaterialTicket = ticket.type === TicketType.MATERIAL;
  const isAPHRequest = ticket.requestCategory === TicketRequestCategory.APH;
  if (
    isAPHRequest &&
    ticket.requester.role !== UserRole.DIRECTOR &&
    ticket.requester.role !== UserRole.DEPUTY_DIRECTOR &&
    ticket.requester.role !== UserRole.FINANCE
  ) {
    return actionFailure("APH hanya dapat diajukan oleh Direktur, Wakil Direktur, atau Keuangan.");
  }
  const submittedByFinance =
    isAPHRequest && ticket.requester.role === UserRole.FINANCE;
  const submittedByDirector =
    !isMaterialTicket &&
    !isAPHRequest &&
    (ticket.requester.role === UserRole.DIRECTOR ||
      ticket.requester.role === UserRole.DEPUTY_DIRECTOR);
  const nextStatus = isMaterialTicket
    ? TicketStatus.PROCESSED_LOGISTIC
    : isAPHRequest || submittedByDirector
      ? TicketStatus.WAITING_FINANCE_PAYMENT
      : TicketStatus.PENDING_DIRECTOR;
  const projectCoordinatorId =
    isMaterialTicket &&
    ticket.project?.fieldPicId &&
    ticket.project.fieldPicId !== session.user.id &&
    ticket.project.fieldPic?.role !== UserRole.KOORDINATOR
      ? ticket.project.fieldPicId
      : null;

  return transitionTicket({
    ticketId,
    expectedStatus: TicketStatus.DRAFT,
    nextStatus,
    allowedRoles: null,
    action: "SUBMITTED",
    directorApproval: submittedByDirector,
    notes: isMaterialTicket
      ? "Tiket material diajukan dan diteruskan langsung ke antrean Logistik (tanpa melewati antrean Direktur)."
      : isAPHRequest
        ? "Permintaan APH diajukan langsung ke antrean pembayaran Keuangan."
        : submittedByDirector
          ? "Pengajuan dibuat Direktur dan diteruskan langsung ke Keuangan."
          : "Tiket diajukan untuk persetujuan Direktur.",
    requesterOnly: true,
    notifications: [
      ...(isMaterialTicket
        ? [
            {
              roleTarget: UserRole.LOGISTICS,
              title: "Tiket Material Baru - Proses Logistik",
              message: `${ticket.ticketNumber} · ${ticket.title} diteruskan langsung dari lapangan untuk diproses Logistik.`,
              actionUrl: `/apps/logistics?tab=tickets&openSheet=${encodeURIComponent(ticketId)}`,
              type: NotificationType.APPROVAL,
            },
            {
              roleTarget: UserRole.KOORDINATOR,
              title: "Permintaan Material Baru",
              message: `${ticket.ticketNumber} · ${ticket.title} telah diteruskan ke Logistik.`,
              actionUrl: `/apps/tickets?openSheet=${encodeURIComponent(ticketId)}`,
              type: NotificationType.INFO,
            },
            ...(projectCoordinatorId
              ? [
                  {
                    userId: projectCoordinatorId,
                    title: "Permintaan Material Proyek Baru",
                    message: `${ticket.ticketNumber} · ${ticket.title} telah diteruskan ke Logistik.`,
                    actionUrl: `/apps/tickets?openSheet=${encodeURIComponent(ticketId)}`,
                    type: NotificationType.INFO,
                  },
                ]
              : []),
          ]
        : isAPHRequest || submittedByDirector
          ? submittedByFinance
            ? []
            : [
                {
                  roleTarget: UserRole.FINANCE,
                  title: isAPHRequest
                    ? "Permintaan APH Menunggu Pembayaran"
                    : "Pengajuan Menunggu Pembayaran Keuangan",
                  message: `${ticket.ticketNumber} · ${ticket.title} menunggu pembayaran Keuangan.`,
                  actionUrl: `/apps/finance?tab=payments&openSheet=${encodeURIComponent(ticketId)}`,
                  type: NotificationType.APPROVAL,
                },
              ]
          : [
              {
                roleTarget: [UserRole.DIRECTOR, UserRole.DEPUTY_DIRECTOR],
                title: "Tiket Menunggu Persetujuan",
                message: `${ticket.ticketNumber} · ${ticket.title} membutuhkan persetujuan eksekutif.`,
                actionUrl: `/apps/approvals?tab=direct-purchase&openSheet=${encodeURIComponent(ticketId)}`,
                type: NotificationType.APPROVAL,
              },
            ]),
    ],
  });
}

export async function approveByDirector(
  ticketId: string,
  type: TicketType,
): Promise<TicketActionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return actionFailure("Silakan masuk untuk menyetujui tiket.");
  }
  if (
    session.user.role !== UserRole.DIRECTOR &&
    session.user.role !== UserRole.DEPUTY_DIRECTOR
  ) {
    return actionFailure(
      "Hanya Direktur atau Wakil Direktur yang dapat menyetujui tiket.",
    );
  }

  const ticket = await prisma.ticket.findUnique({
    where: { id: ticketId },
    select: {
      type: true,
      requestCategory: true,
      ticketNumber: true,
      title: true,
      requesterId: true,
    },
  });
  if (!ticket) {
    return actionFailure("Tiket tidak ditemukan.");
  }
  if (ticket.requestCategory === TicketRequestCategory.APH) {
    return actionFailure(
      "Permintaan APH diteruskan langsung ke Keuangan dan tidak memerlukan persetujuan Direktur.",
    );
  }
  if (ticket.type !== type) {
    return actionFailure("Jenis tiket tidak sesuai dengan data tiket.");
  }

  const nextStatus =
    type === TicketType.MATERIAL
      ? TicketStatus.PROCESSED_LOGISTIC
      : TicketStatus.WAITING_FINANCE_PAYMENT;
  const approverLabel =
    session.user.role === UserRole.DEPUTY_DIRECTOR
      ? "Wakil Direktur"
      : "Direktur";
  const nextStageLabel =
    nextStatus === TicketStatus.PROCESSED_LOGISTIC ? "Logistik" : "Keuangan";

  return transitionTicket({
    ticketId,
    expectedStatus: TicketStatus.PENDING_DIRECTOR,
    nextStatus,
    allowedRoles: [UserRole.DIRECTOR, UserRole.DEPUTY_DIRECTOR],
    action: "APPROVED_BY_DIR",
    notes: `Disetujui ${approverLabel}; diteruskan ke ${nextStageLabel}.`,
    directorApproval: true,
    notifications: [
      nextStatus === TicketStatus.PROCESSED_LOGISTIC
        ? {
            roleTarget: UserRole.LOGISTICS,
            title: "Tiket Material Disetujui - Proses Logistik",
            message: `${ticket.ticketNumber} · ${ticket.title} telah disetujui ${approverLabel} dan siap diproses Logistik.`,
            actionUrl: `/apps/logistics?tab=tickets&openSheet=${encodeURIComponent(ticketId)}`,
            type: NotificationType.APPROVAL,
          }
        : {
            roleTarget: UserRole.FINANCE,
            title:
              ticket.requestCategory === TicketRequestCategory.SHIPPING_COST
                ? "Biaya Pengiriman Disetujui - Siap Dibayar"
                : "Tiket Disetujui - Menunggu Pembayaran",
            message: `${ticket.ticketNumber} · ${ticket.title} telah disetujui ${approverLabel} dan menunggu pembayaran Keuangan.`,
            actionUrl: `/apps/finance?tab=payments&openSheet=${encodeURIComponent(ticketId)}`,
            type: NotificationType.APPROVAL,
          },
      ...(ticket.requesterId !== session.user.id
        ? [
            {
              userId: ticket.requesterId,
              title: "Tiket Disetujui Direksi",
              message: `${ticket.ticketNumber} · ${ticket.title} disetujui ${approverLabel} dan diteruskan ke ${nextStageLabel}.`,
              actionUrl: `/apps/tickets?openSheet=${encodeURIComponent(ticketId)}`,
              type: NotificationType.SUCCESS,
            },
          ]
        : []),
    ],
  });
}

async function decideTicketByDirector(
  ticketId: string,
  type: TicketType,
  reason: string,
  decision: "REJECT" | "REVISION",
): Promise<TicketActionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return actionFailure("Silakan masuk untuk meninjau tiket.");
  }
  if (
    session.user.role !== UserRole.DIRECTOR &&
    session.user.role !== UserRole.DEPUTY_DIRECTOR
  ) {
    return actionFailure(
      "Hanya Direktur atau Wakil Direktur yang dapat meninjau tiket.",
    );
  }
  if (
    typeof ticketId !== "string" ||
    !ticketId ||
    !isTicketType(type) ||
    typeof reason !== "string" ||
    reason.trim().length < 3 ||
    reason.trim().length > 2000
  ) {
    return actionFailure("Alasan wajib diisi (3–2.000 karakter).");
  }

  const ticket = await prisma.ticket.findUnique({
    where: { id: ticketId },
    select: {
      type: true,
      requestCategory: true,
      ticketNumber: true,
      title: true,
      requesterId: true,
    },
  });
  if (!ticket) return actionFailure("Tiket tidak ditemukan.");
  if (ticket.type !== type) {
    return actionFailure("Jenis tiket tidak sesuai dengan data tiket.");
  }
  if (ticket.requestCategory === TicketRequestCategory.APH) {
    return actionFailure(
      "Permintaan APH diteruskan langsung ke Keuangan dan tidak memerlukan persetujuan Direktur.",
    );
  }

  const rejected = decision === "REJECT";
  const decisionLabel = rejected ? "ditolak" : "memerlukan revisi";
  return transitionTicket({
    ticketId,
    expectedStatus: TicketStatus.PENDING_DIRECTOR,
    nextStatus: rejected ? TicketStatus.REJECTED : TicketStatus.DRAFT,
    allowedRoles: [UserRole.DIRECTOR, UserRole.DEPUTY_DIRECTOR],
    action: rejected ? "REJECTED_BY_DIR" : "REVISION_REQUESTED_BY_DIR",
    notes: `${decisionLabel} oleh ${session.user.role === UserRole.DEPUTY_DIRECTOR ? "Wakil Direktur" : "Direktur"}: ${reason.trim()}`,
    notifications: [
      {
        userId: ticket.requesterId,
        title: rejected ? "Tiket Ditolak Direktur" : "Tiket Memerlukan Revisi",
        message: `${ticket.ticketNumber} · ${ticket.title} ${decisionLabel}. Catatan: ${reason.trim()}`,
        actionUrl: `/apps/tickets?openSheet=${encodeURIComponent(ticketId)}`,
        type: rejected ? NotificationType.WARNING : NotificationType.INFO,
      },
    ],
  });
}

export async function rejectTicketByDirector(
  ticketId: string,
  type: TicketType,
  reason: string,
): Promise<TicketActionResult> {
  return decideTicketByDirector(ticketId, type, reason, "REJECT");
}

export async function requestTicketRevisionByDirector(
  ticketId: string,
  type: TicketType,
  reason: string,
): Promise<TicketActionResult> {
  return decideTicketByDirector(ticketId, type, reason, "REVISION");
}

const LOGISTICS_PROCESSABLE_TICKET_STATUSES: TicketStatus[] = [
  TicketStatus.APPROVED_DIR,
  TicketStatus.PROCESSED_LOGISTIC,
  TicketStatus.PROCESSED_FINANCE,
  TicketStatus.WAITING_FINANCE_PAYMENT,
  TicketStatus.ASSIGNED_TO_MOVER,
  TicketStatus.IN_TRANSIT,
];

export async function processLogisticsMaterial(
  ticketId: string,
  actionType: "READY_WAREHOUSE" | "BUY_STORE",
  invoiceFile?: File,
  externalDelivery?: {
    vehicleDocumentNumber: string;
    vehiclePlate: string;
    driverName: string;
    driverIdentityNumber: string;
    driverPhone: string;
  },
  vehicleId?: string,
  invoiceInput?: Omit<VendorInvoiceInput, "documentUrl">,
  poPublicCode?: string,
  proofDocType?: string,
): Promise<TicketActionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return actionFailure("Silakan masuk untuk memproses tiket.");
  }
  if (
    session.user.role !== UserRole.LOGISTICS &&
    session.user.role !== UserRole.ADMINISTRATIONS &&
    session.user.role !== UserRole.DIRECTOR &&
    session.user.role !== UserRole.DEPUTY_DIRECTOR
  ) {
    return actionFailure("Hanya Logistik, Administrasi, atau Direktur yang dapat memproses tiket material.");
  }
  if (actionType !== "READY_WAREHOUSE" && actionType !== "BUY_STORE") {
    return actionFailure("Pilihan proses Logistik tidak valid.");
  }

  if (actionType === "READY_WAREHOUSE") {
    return createWarehouseDeliveryOrder(
      ticketId,
      session.user.id,
      session.user.name ?? "Tim Logistik",
      externalDelivery,
      undefined,
      undefined,
      vehicleId,
    );
  }

  const normalizedPoCode = poPublicCode?.trim() || undefined;
  const approvedPurchaseOrders = await prisma.purchaseOrder.findMany({
    where: {
      ticketId,
      status: POStatus.APPROVED,
      ...(normalizedPoCode ? { publicCode: normalizedPoCode } : {}),
    },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      publicCode: true,
      poNumber: true,
      paidAt: true,
      vendorPoSentAt: true,
      vendorInvoiceUrl: true,
      invoices: { select: { id: true }, take: 1 },
    },
  });
  const approvedPurchaseOrder =
    approvedPurchaseOrders.find(
      (po) => !po.paidAt && !po.vendorInvoiceUrl && po.invoices.length === 0,
    ) ??
    approvedPurchaseOrders[0] ??
    null;
  if (!approvedPurchaseOrder) {
    return actionFailure(
      "Buat PO untuk tiket ini dan tunggu persetujuan Finance serta Direktur sebelum mengirim invoice.",
    );
  }
  if (approvedPurchaseOrder.paidAt) {
    return actionFailure(
      `PO ${approvedPurchaseOrder.poNumber} sudah dibayar dan masuk ke stok gudang. Terbitkan DO melalui opsi stok gudang.`,
    );
  }
  if (
    approvedPurchaseOrder.vendorInvoiceUrl ||
    approvedPurchaseOrder.invoices.length > 0
  ) {
    return actionFailure(
      `Invoice/bon untuk PO ${approvedPurchaseOrder.poNumber} sudah pernah dikirim.`,
    );
  }
  if (!approvedPurchaseOrder.vendorPoSentAt) {
    return actionFailure("Logistik harus mengirim PO ke vendor sebelum mengunggah invoice.");
  }
  if (!invoiceInput || !(invoiceFile instanceof File)) {
    return actionFailure("Lengkapi data invoice dan pilih file invoice/bon.");
  }

  const ticketBeforeUpload = await prisma.ticket.findUnique({
    where: { id: ticketId },
    select: {
      id: true,
      type: true,
      status: true,
      projectId: true,
      purchaseReceiptUrl: true,
    },
  });
  if (
    !ticketBeforeUpload ||
    ticketBeforeUpload.type !== TicketType.MATERIAL ||
    !LOGISTICS_PROCESSABLE_TICKET_STATUSES.includes(ticketBeforeUpload.status)
  ) {
    return actionFailure("Tiket tidak lagi berada di antrean Logistik untuk invoice.");
  }
  const invoiceFields = vendorInvoiceInputSchema.safeParse({
    ...invoiceInput,
    documentUrl: "https://res.cloudinary.com/validation/placeholder.pdf",
  });
  if (!invoiceFields.success) {
    return actionFailure(
      invoiceFields.error.issues[0]?.message ?? "Data invoice tidak valid.",
    );
  }

  const extension = invoiceFile.name.split(".").at(-1)?.toLowerCase();
  const poInvoiceContext: AssetUploadContext = {
    projectId: ticketBeforeUpload.projectId ?? null,
    kind: normalizeFinanceAssetKind(proofDocType, "INV"),
    docType: "PO_INVOICE",
    entityType: "PurchaseOrder",
    entityId: approvedPurchaseOrder.id,
    ticketId,
    uploadedById: session.user.id,
  };
  let documentUrl = "";
  let parsedInvoice: ReturnType<typeof vendorInvoiceInputSchema.safeParse>;
  try {
    if (extension === "pdf") {
      documentUrl = await uploadCloudinaryRawFile(
        invoiceFile,
        PURCHASE_ORDER_INVOICE_CLOUDINARY_FOLDER,
        ["pdf"],
        5 * 1024 * 1024,
        poInvoiceContext,
      );
    } else if (["jpg", "jpeg", "png", "webp"].includes(extension ?? "")) {
      documentUrl = (
        await uploadCloudinaryPhoto(
          invoiceFile,
          PURCHASE_ORDER_INVOICE_CLOUDINARY_FOLDER,
          5 * 1024 * 1024,
          poInvoiceContext,
        )
      ).secureUrl;
    } else {
      return actionFailure("File invoice/bon harus PDF, JPG, PNG, atau WEBP maksimal 5 MB.");
    }
    if (!isPurchaseOrderInvoiceUrl(documentUrl)) {
      throw new Error("URL invoice/bon yang diunggah tidak valid.");
    }
    parsedInvoice = vendorInvoiceInputSchema.safeParse({
      ...invoiceInput,
      documentUrl,
    });
    if (!parsedInvoice.success) {
      throw new Error("Data invoice tidak valid.");
    }
  } catch (error) {
    if (documentUrl) {
      try {
        if (documentUrl.includes("/raw/upload/")) {
          await removeCloudinaryRawFile(documentUrl);
        } else {
          await removeCloudinaryPhoto(documentUrl);
        }
      } catch (cleanupError) {
        console.error("Removing unattached ticket invoice failed:", cleanupError);
      }
    }
    if (
      error instanceof CloudinaryPhotoValidationError ||
      error instanceof CloudinaryRawFileValidationError
    ) {
      return actionFailure(error.message);
    }
    console.error("Uploading ticket PO invoice failed:", error);
    return actionFailure(
      error instanceof Error ? error.message : "Invoice gagal diunggah.",
    );
  }

  let invoiceId: string;
  try {
    invoiceId = await prisma.$transaction(async (transaction) => {
      await lockTicketFulfillment(transaction, ticketId);
      const ticket = await transaction.ticket.findUnique({
        where: { id: ticketId },
        select: {
          id: true,
          ticketNumber: true,
          status: true,
          type: true,
          title: true,
          projectId: true,
          purchaseReceiptUrl: true,
          purchaseOrders: {
            where: {
              status: POStatus.APPROVED,
              ...(normalizedPoCode ? { publicCode: normalizedPoCode } : {}),
            },
            orderBy: { createdAt: "desc" },
            select: {
              id: true,
              poNumber: true,
              vendorName: true,
              paymentMethod: true,
              paymentBankName: true,
              paymentAccountNumber: true,
              paymentAccountName: true,
              includeTax: true,
              vendorPoSentAt: true,
              vendorInvoiceUrl: true,
              invoices: { select: { id: true }, take: 1 },
              paidAt: true,
              paymentTransactions: {
                where: { status: PaymentStatus.PAID },
                select: { id: true },
                take: 1,
              },
              items: {
                orderBy: { id: "asc" },
                select: {
                  itemCode: true,
                  itemName: true,
                  quantity: true,
                  unit: true,
                  unitPrice: true,
                },
              },
            },
          },
        },
      });
      if (!ticket || ticket.type !== TicketType.MATERIAL) {
        throw new Error("Tiket material tidak ditemukan.");
      }
      if (!LOGISTICS_PROCESSABLE_TICKET_STATUSES.includes(ticket.status)) {
        throw new Error("Tiket tidak lagi berada di antrean Logistik.");
      }
      const order =
        ticket.purchaseOrders.find(
          (candidate) => candidate.id === approvedPurchaseOrder.id,
        ) ?? null;
      if (!order || order.paidAt || order.paymentTransactions.length > 0) {
        throw new Error("PO tidak ditemukan atau pembayaran sudah dimulai.");
      }
      if (order.vendorInvoiceUrl || order.invoices.length > 0) {
        throw new Error(
          `Invoice/bon untuk PO ${order.poNumber} sudah pernah dikirim.`,
        );
      }
      if (!order.vendorPoSentAt) {
        throw new Error("Logistik harus mengirim PO ke vendor sebelum mengunggah invoice.");
      }
      const items = order.items.map((item) => ({
        itemCode: item.itemCode,
        description: item.itemName,
        quantity: item.quantity,
        unit: item.unit,
        unitPrice: item.unitPrice,
        totalPrice: item.quantity * item.unitPrice,
      }));
      const subTotal = items.reduce((sum, item) => sum + item.totalPrice, 0);
      const tax = order.includeTax ? Math.round(subTotal * 0.11) : 0;
      const deduction = 0;
      const grandTotal = subTotal + tax - deduction;
      if (!Number.isFinite(grandTotal) || grandTotal <= 0) {
        throw new Error("Total invoice harus lebih besar dari nol.");
      }
      const poUpdate = await transaction.purchaseOrder.updateMany({
        where: {
          id: order.id,
          status: POStatus.APPROVED,
          OR: [
            { vendorInvoiceUrl: null },
            { vendorInvoiceUrl: { isSet: false } },
            { vendorInvoiceUrl: "" },
          ],
        },
        data: {
          vendorInvoiceUrl: parsedInvoice.data.documentUrl,
          vendorInvoiceUploadedAt: new Date(),
          vendorInvoiceUploadedById: session.user.id,
        },
      });
      if (poUpdate.count !== 1) {
        throw new Error("Status PO berubah. Muat ulang sebelum mengirim invoice.");
      }
      const shouldMoveToWaitingFinance =
        ticket.status === TicketStatus.APPROVED_DIR ||
        ticket.status === TicketStatus.PROCESSED_LOGISTIC ||
        ticket.status === TicketStatus.PROCESSED_FINANCE;
      await transaction.ticket.update({
        where: { id: ticketId },
        data: {
          ...(shouldMoveToWaitingFinance
            ? { status: TicketStatus.WAITING_FINANCE_PAYMENT }
            : {}),
          ...(ticket.purchaseReceiptUrl
            ? {}
            : { purchaseReceiptUrl: parsedInvoice.data.documentUrl }),
          updatedAt: new Date(),
        },
      });
      const invoice = await transaction.invoice.create({
        data: {
          publicCode: await generateAvailablePublicCode(transaction),
          invoiceNumber: parsedInvoice.data.invoiceNumber?.trim() || null,
          poId: order.id,
          projectId: ticket.projectId,
          vendorName: order.vendorName,
          periodOrDate: parsedInvoice.data.periodOrDate?.trim() || null,
          paymentMethod: order.paymentMethod,
          bankAccount:
            order.paymentMethod === POPaymentMethod.TRANSFER
              ? formatVendorBankAccount({
                  bankName: order.paymentBankName,
                  bankAccount: order.paymentAccountNumber,
                  bankHolder: order.paymentAccountName,
                })
              : null,
          documentUrl: parsedInvoice.data.documentUrl,
          subTotal,
          tax,
          deduction,
          grandTotal,
          status: "UNPAID",
          items: { create: items },
        },
        select: { id: true },
      });
      await transaction.ticketAuditLog.create({
        data: {
          id: randomUUID(),
          ticketId,
          userId: session.user.id,
          action: "LOGISTICS_BUY_STORE",
          notes: `Invoice${parsedInvoice.data.invoiceNumber ? ` ${parsedInvoice.data.invoiceNumber}` : " tanpa nomor"} PO ${order.poNumber} diteruskan ke Keuangan.`,
        },
      });
      await sendNotification({
        roleTarget: UserRole.FINANCE,
        title: "Invoice PO Siap Dibayar",
        message: `Invoice${parsedInvoice.data.invoiceNumber ? ` ${parsedInvoice.data.invoiceNumber}` : " tanpa nomor"} untuk PO #${order.poNumber} siap diperiksa dan diproses.`,
        actionUrl: `/apps/finance?tab=payments&openSheet=${encodeURIComponent(ticketId)}`,
        type: NotificationType.APPROVAL,
        database: transaction,
      });
      return invoice.id;
    });
  } catch (error) {
    console.error("Ticket purchase order invoice submission failed:", error);
    try {
      if (documentUrl.includes("/raw/upload/")) {
        await removeCloudinaryRawFile(documentUrl);
      } else {
        await removeCloudinaryPhoto(documentUrl);
      }
    } catch (cleanupError) {
      console.error("Removing unattached ticket invoice failed:", cleanupError);
    }
    return actionFailure(
      error instanceof Error
        ? error.message
        : "Invoice gagal dikirim ke Keuangan. Silakan coba kembali.",
    );
  }
  revalidatePath("/apps/logistics");
  revalidatePath("/apps/finance");
  revalidatePath("/apps/tickets");
  revalidatePath("/apps/orders");
  return {
    success: true,
    message: `Invoice${parsedInvoice.data.invoiceNumber ? ` ${parsedInvoice.data.invoiceNumber}` : " tanpa nomor"} PO ${approvedPurchaseOrder.poNumber} berhasil dikirim ke Keuangan.`,
    invoiceId,
  };
}

export async function fulfillTicketItemsFromStock(
  ticketId: string,
  ticketItemIds: string[],
  moverAssigneeId: string,
  vehicleId: string,
): Promise<TicketActionResult> {
  const session = await auth();
  if (
    !session?.user?.id ||
    (session.user.role !== UserRole.LOGISTICS &&
      session.user.role !== UserRole.ADMINISTRATIONS &&
      session.user.role !== UserRole.DIRECTOR &&
      session.user.role !== UserRole.DEPUTY_DIRECTOR)
  ) {
    return actionFailure("Hanya Logistik, Administrasi, atau Direktur yang dapat memenuhi tiket dari stok.");
  }
  if (
    !isBoundedText(ticketId, 64) ||
    !Array.isArray(ticketItemIds) ||
    ticketItemIds.length === 0 ||
    ticketItemIds.length > 200 ||
    ticketItemIds.some((id) => !isBoundedText(id, 64)) ||
    new Set(ticketItemIds).size !== ticketItemIds.length
  ) {
    return actionFailure("Pilih setidaknya satu item tiket yang valid.");
  }
  if (!isBoundedText(moverAssigneeId, 64) || !isBoundedText(vehicleId, 64)) {
    return actionFailure("Pilih Mover dan kendaraan sebelum membuat DO.");
  }
  return createWarehouseDeliveryOrder(
    ticketId,
    session.user.id,
    session.user.name ?? "Tim Logistik",
    undefined,
    ticketItemIds,
    moverAssigneeId,
    vehicleId,
  );
}

export async function checkTicketItemsStock(
  ticketId: string,
  ticketItemIds: string[],
): Promise<TicketActionResult> {
  const session = await auth();
  if (
    !session?.user?.id ||
    (session.user.role !== UserRole.LOGISTICS &&
      session.user.role !== UserRole.ADMINISTRATIONS &&
      session.user.role !== UserRole.DIRECTOR &&
      session.user.role !== UserRole.DEPUTY_DIRECTOR)
  ) {
    return actionFailure("Hanya Logistik, Administrasi, atau Direktur yang dapat memeriksa saldo gudang.");
  }
  if (
    !isBoundedText(ticketId, 64) ||
    !Array.isArray(ticketItemIds) ||
    ticketItemIds.length === 0 ||
    ticketItemIds.length > 200 ||
    ticketItemIds.some((id) => !isBoundedText(id, 64)) ||
    new Set(ticketItemIds).size !== ticketItemIds.length
  ) {
    return actionFailure("Pilih setidaknya satu item tiket yang valid.");
  }

  try {
    const stockCheck = await prisma.$transaction(async (transaction) => {
      await lockTicketFulfillment(transaction, ticketId);
      const ticket = await transaction.ticket.findUnique({
        where: { id: ticketId },
        select: {
          type: true,
          status: true,
          moverAssigneeId: true,
          items: {
            where: { id: { in: ticketItemIds } },
            select: {
              id: true,
              itemName: true,
              quantity: true,
              unit: true,
              stockItemId: true,
              status: true,
              categoryHint: true,
            },
          },
        },
      });
      if (
        !ticket ||
        ticket.type !== TicketType.MATERIAL ||
        !LOGISTICS_PROCESSABLE_TICKET_STATUSES.includes(ticket.status)
      ) {
        throw new Error("Tiket material tidak lagi berada di antrean Logistik.");
      }
      if (
        ticket.items.length !== ticketItemIds.length ||
        ticket.items.some(
          (item) => item.status !== FulfillmentStatus.PENDING,
        )
      ) {
        throw new Error(
          "Sebagian item sudah diproses. Muat ulang tiket.",
        );
      }
      if (
        ticket.items.some(
          (item) => item.categoryHint === TicketCategoryHint.CONTRACT,
        )
      ) {
        throw new Error(
          "Item Kontrak Material Alam tidak dipenuhi dari stok gudang; catat melalui Surat Jalan Kontrak Curah.",
        );
      }
      const stockItems = await transaction.stockItem.findMany({
        select: {
          id: true,
          sku: true,
          name: true,
          unit: true,
          stockQuantity: true,
          unitPrice: true,
        },
      });
      const availability = evaluateWarehouseItemAvailability(
        ticket.items,
        stockItems,
      );
      if (!availability.success) return availability;
      const activePurchases = await transaction.directStockPurchase.findMany({
        where: {
          ticketId,
          status: DirectStockPurchaseStatus.PENDING_RECEIPT,
        },
        select: {
          purchaseNumber: true,
          items: { select: { stockItemId: true, itemName: true, unit: true } },
        },
      });
      const activePurchaseByItem = new Map<string, string>();
      const activePurchaseByStockItemId = new Map<string, string>();
      for (const purchase of activePurchases) {
        for (const item of purchase.items) {
          activePurchaseByStockItemId.set(
            item.stockItemId,
            purchase.purchaseNumber,
          );
          activePurchaseByItem.set(
            ticketStockItemKey(item.itemName, item.unit),
            purchase.purchaseNumber,
          );
        }
      }
      const items = availability.items.map((item) => {
        const pendingPurchaseNumber =
          (item.stockItemId
            ? activePurchaseByStockItemId.get(item.stockItemId)
            : undefined) ??
          activePurchaseByItem.get(
            ticketStockItemKey(item.itemName, item.unit),
          );
        return {
          ...item,
          ready: pendingPurchaseNumber ? false : item.ready,
          pendingPurchaseNumber,
          message: pendingPurchaseNumber
            ? `Selesaikan pesanan ${pendingPurchaseNumber} sebelum memenuhi atau memesan barang ini kembali.`
            : item.message,
        };
      });
      const readyItemIds = items
        .filter((item) => item.ready)
        .map((item) => item.ticketItemId);
      const needsOrderItemIds = items
        .filter((item) => !item.ready && !item.pendingPurchaseNumber)
        .map((item) => item.ticketItemId);
      const [movers, vehicles] =
        readyItemIds.length > 0
          ? await Promise.all([
              transaction.user.findMany({
                where: { role: UserRole.MOVER, isActive: true },
                orderBy: { name: "asc" },
                select: { id: true, name: true },
              }),
              transaction.vehicle.findMany({
                where: {
                  status: "AVAILABLE",
                  odometerInitialized: true,
                  deliveryOrders: {
                    none: {
                      status: { in: [DOStatus.PENDING, DOStatus.IN_TRANSIT] },
                    },
                  },
                },
                orderBy: { plateNumber: "asc" },
                select: {
                  id: true,
                  plateNumber: true,
                  vehicleType: true,
                  brand: true,
                  modelName: true,
                },
              }),
            ])
          : [[], []];
      return {
        success: true as const,
        message: "Status stok diperiksa.",
        items,
        readyItemIds,
        needsOrderItemIds,
        movers,
        vehicles,
        moverAssigneeId: ticket.moverAssigneeId,
      };
    });

    if (!stockCheck.success) {
      return {
        success: false,
        message: stockCheck.message,
      };
    }
    return {
      success: true,
      message: "Status stok setiap barang berhasil diperiksa.",
      stockAvailability: stockCheck.items,
      readyItemIds: stockCheck.readyItemIds,
      needsOrderItemIds: stockCheck.needsOrderItemIds,
      movers: stockCheck.movers,
      vehicles: stockCheck.vehicles,
      moverAssigneeId: stockCheck.moverAssigneeId,
    };
  } catch (error) {
    console.error("Ticket warehouse stock check failed:", error);
    return actionFailure(
      error instanceof Error
        ? error.message
        : "Saldo gudang gagal diperiksa. Silakan coba kembali.",
    );
  }
}

export async function mapTicketItemToStock(
  ticketId: string,
  ticketItemId: string,
  stockItemId: string,
): Promise<TicketActionResult> {
  const session = await auth();
  if (
    !session?.user?.id ||
    (session.user.role !== UserRole.LOGISTICS &&
      session.user.role !== UserRole.ADMINISTRATIONS &&
      session.user.role !== UserRole.DIRECTOR &&
      session.user.role !== UserRole.DEPUTY_DIRECTOR)
  ) {
    return actionFailure("Hanya Logistik, Administrasi, atau Direktur yang dapat menautkan barang ke SKU.");
  }
  if (
    !isBoundedText(ticketId, 64) ||
    !isBoundedText(ticketItemId, 64) ||
    !isBoundedText(stockItemId, 64)
  ) {
    return actionFailure("Pilih tiket, item, dan SKU yang valid.");
  }

  try {
    const mappedSku = await prisma.$transaction(async (transaction) => {
      await lockTicketFulfillment(transaction, ticketId);
      const ticket = await transaction.ticket.findUnique({
        where: { id: ticketId },
        select: {
          type: true,
          status: true,
          items: {
            where: { id: ticketItemId },
            select: {
              id: true,
              status: true,
              categoryHint: true,
              poItemId: true,
              doItemId: true,
              estimatedCost: true,
            },
          },
        },
      });
      if (
        !ticket ||
        ticket.type !== TicketType.MATERIAL ||
        !LOGISTICS_PROCESSABLE_TICKET_STATUSES.includes(ticket.status)
      ) {
        throw new Error("Tiket material tidak lagi berada di antrean Logistik.");
      }
      const ticketItem = ticket.items[0];
      if (ticketItem?.categoryHint === TicketCategoryHint.CONTRACT) {
        throw new Error(
          "Item Kontrak Material Alam tidak ditautkan ke SKU stok gudang.",
        );
      }
      if (
        !ticketItem ||
        ticketItem.status !== FulfillmentStatus.PENDING ||
        ticketItem.poItemId ||
        ticketItem.doItemId
      ) {
        throw new Error("Item tiket sudah diproses atau tidak dapat dipetakan.");
      }
      const stockItem = await transaction.stockItem.findUnique({
        where: { id: stockItemId },
        select: { id: true, sku: true, unitPrice: true },
      });
      if (!stockItem) {
        throw new Error("SKU yang dipilih tidak ditemukan di katalog stok.");
      }
      const zeroScaled = BigInt(0);
      const shouldSnapshotPrice =
        (ticketItem.estimatedCost === null ||
          ticketItem.estimatedCost <= zeroScaled) &&
        stockItem.unitPrice > zeroScaled;
      await transaction.ticketItem.update({
        where: { id: ticketItem.id },
        data: {
          stockItemId: stockItem.id,
          ...(shouldSnapshotPrice ? { estimatedCost: stockItem.unitPrice } : {}),
        },
      });
      await transaction.ticketAuditLog.create({
        data: {
          id: randomUUID(),
          ticketId,
          userId: session.user.id,
          action: "LOGISTICS_TICKET_ITEM_SKU_MAPPED",
          notes: `Item tiket ${ticketItem.id} ditautkan ke SKU ${stockItem.sku}.`,
        },
      });
      return stockItem.sku;
    });

    revalidatePath("/apps/tickets");
    revalidatePath("/apps/logistics");
    return {
      success: true,
      message: `Item berhasil ditautkan ke SKU ${mappedSku}. Periksa ulang status stok.`,
    };
  } catch (error) {
    console.error("Ticket item SKU mapping failed:", error);
    return actionFailure(
      error instanceof Error
        ? error.message
        : "Item tiket gagal ditautkan ke SKU.",
    );
  }
}

export async function switchTicketItemsToPurchase(
  ticketId: string,
  ticketItemIds: string[],
): Promise<TicketActionResult> {
  const session = await auth();
  if (
    !session?.user?.id ||
    (session.user.role !== UserRole.LOGISTICS &&
      session.user.role !== UserRole.ADMINISTRATIONS &&
      session.user.role !== UserRole.DIRECTOR &&
      session.user.role !== UserRole.DEPUTY_DIRECTOR)
  ) {
    return actionFailure("Hanya Logistik, Administrasi, atau Direktur yang dapat mengalihkan sumber item.");
  }
  if (
    !isBoundedText(ticketId, 64) ||
    !Array.isArray(ticketItemIds) ||
    ticketItemIds.length === 0 ||
    ticketItemIds.length > 200 ||
    ticketItemIds.some((id) => !isBoundedText(id, 64)) ||
    new Set(ticketItemIds).size !== ticketItemIds.length
  ) {
    return actionFailure("Pilih setidaknya satu item tiket yang valid.");
  }

  try {
    await prisma.$transaction(async (transaction) => {
      await lockTicketFulfillment(transaction, ticketId);
      const ticket = await transaction.ticket.findUnique({
        where: { id: ticketId },
        select: {
          ticketNumber: true,
          type: true,
          status: true,
          items: {
            where: { id: { in: ticketItemIds } },
            select: {
              id: true,
              itemName: true,
              quantity: true,
              unit: true,
              stockItemId: true,
              status: true,
              categoryHint: true,
            },
          },
        },
      });
      if (
        !ticket ||
        ticket.type !== TicketType.MATERIAL ||
        !LOGISTICS_PROCESSABLE_TICKET_STATUSES.includes(ticket.status)
      ) {
        throw new Error("Tiket material tidak lagi berada di antrean Logistik.");
      }
      if (
        ticket.items.some(
          (item) => item.categoryHint === TicketCategoryHint.CONTRACT,
        )
      ) {
        throw new Error(
          "Item Kontrak Material Alam tidak dialihkan ke PO pembelian baru; catat pengiriman melalui Surat Jalan Kontrak Curah.",
        );
      }
      if (
        ticket.items.length !== ticketItemIds.length ||
        ticket.items.some(
          (item) =>
            item.status !== FulfillmentStatus.PENDING ||
            (item.categoryHint !== TicketCategoryHint.WAREHOUSE &&
              item.categoryHint !== TicketCategoryHint.PURCHASE),
        )
      ) {
        throw new Error(
          "Sebagian item sudah diproses. Muat ulang tiket.",
        );
      }
      const stockItems = await transaction.stockItem.findMany({
        select: {
          id: true,
          sku: true,
          name: true,
          unit: true,
          stockQuantity: true,
          unitPrice: true,
        },
      });
      const availability = evaluateWarehouseItemAvailability(
        ticket.items,
        stockItems,
      );
      if (!availability.success) {
        throw new Error(availability.message);
      }
      if (availability.items.some((item) => item.ready)) {
        throw new Error(
          "Sebagian item masih tersedia di gudang. Teruskan hanya item yang berstatus perlu pemesanan.",
        );
      }
      const warehouseItemIds = ticket.items
        .filter((item) => item.categoryHint === TicketCategoryHint.WAREHOUSE)
        .map((item) => item.id);
      if (warehouseItemIds.length > 0) {
        const changed = await transaction.ticketItem.updateMany({
          where: {
            ticketId,
            id: { in: warehouseItemIds },
            status: FulfillmentStatus.PENDING,
            categoryHint: TicketCategoryHint.WAREHOUSE,
          },
          data: { categoryHint: TicketCategoryHint.PURCHASE },
        });
        if (changed.count !== warehouseItemIds.length) {
          throw new Error(
            "Status item berubah. Muat ulang tiket lalu coba kembali.",
          );
        }
      }
      await syncTicketStatus(transaction, ticketId);
      await transaction.ticketAuditLog.create({
        data: {
          id: randomUUID(),
          ticketId,
          userId: session.user.id,
          action: "LOGISTICS_SWITCHED_TO_PURCHASE",
          notes: `Item dengan stok belum mencukupi diteruskan ke pengadaan baru: ${ticket.items
            .map((item) => item.itemName)
            .join(", ")}.`,
        },
      });
    });
  } catch (error) {
    console.error("Ticket item purchase fallback failed:", error);
    return actionFailure(
      error instanceof Error
        ? error.message
        : "Item gagal dialihkan ke pengadaan baru. Silakan coba kembali.",
    );
  }

  revalidatePath("/apps/tickets");
  revalidatePath("/apps/logistics");
  return {
    success: true,
    message: "Item yang belum ready diteruskan ke form pesanan Logistik.",
  };
}

export async function createLogisticsPurchaseOrderForTicket(
  ticketId: string,
  vendorName: string,
  items: Array<{
    ticketItemId?: string;
    stockItemId?: string | null;
    itemName: string;
    quantity: number;
    unit: string;
    unitPrice: number;
  }>,
  payment: {
    vendorId: string;
    vendorBankAccountId?: string;
    method: POPaymentMethod;
    bankName?: string;
    accountNumber?: string;
    accountName?: string;
    includeTax?: boolean;
    paymentTerms?: string;
  },
): Promise<TicketActionResult> {
  const session = await auth();
  if (
    !session?.user?.id ||
    (session.user.role !== UserRole.LOGISTICS &&
      session.user.role !== UserRole.ADMINISTRATIONS &&
      session.user.role !== UserRole.DIRECTOR &&
      session.user.role !== UserRole.DEPUTY_DIRECTOR)
  ) {
    return actionFailure("Hanya Logistik, Administrasi, atau Direktur yang dapat membuat PO.");
  }
  if (
    !isBoundedText(ticketId, 64) ||
    !isBoundedText(vendorName, 180) ||
    !payment ||
    !isBoundedText(payment.vendorId, 64) ||
    (payment.vendorBankAccountId !== undefined &&
      !isBoundedText(payment.vendorBankAccountId, 64)) ||
    !Object.values(POPaymentMethod).includes(payment.method) ||
    (payment.includeTax !== undefined &&
      typeof payment.includeTax !== "boolean") ||
    (payment.paymentTerms !== undefined &&
      !isBoundedText(payment.paymentTerms, 1200)) ||
    (payment.method === POPaymentMethod.TRANSFER &&
      !payment.vendorBankAccountId &&
      (!isBoundedText(payment.bankName, 120) ||
        !isBoundedText(payment.accountNumber, 80) ||
        !isBoundedText(payment.accountName, 180))) ||
    !Array.isArray(items) ||
    items.length === 0 ||
    items.length > 200 ||
    items.some(
      (item) => {
        if (!item) return true;
        const rawStockId =
          typeof item.stockItemId === "string" ? item.stockItemId.trim() : "";
        const hasStockId = rawStockId.length > 0;
        const hasTicketItemId =
          typeof item.ticketItemId === "string" &&
          item.ticketItemId.trim().length > 0;
        if (hasStockId && !isBoundedText(rawStockId, 64)) return true;
        if (item.ticketItemId !== undefined && !isBoundedText(item.ticketItemId, 64)) {
          return true;
        }
        if (!hasStockId && !hasTicketItemId) return true;
        return (
          !isBoundedText(item.itemName, 180) ||
          !isBoundedText(item.unit, 40) ||
          typeof item.quantity !== "number" ||
          !Number.isFinite(item.quantity) ||
          item.quantity <= 0 ||
          typeof item.unitPrice !== "number" ||
          !Number.isFinite(item.unitPrice) ||
          item.unitPrice <= 0 ||
          item.unitPrice > 1_000_000_000_000
        );
      },
    )
  ) {
    return actionFailure("Vendor dan rincian harga PO wajib diisi dengan benar.");
  }

  try {
    const created = await prisma.$transaction(async (transaction) => {
      await lockTicketFulfillment(transaction, ticketId);
      const ticket = await transaction.ticket.findUnique({
        where: { id: ticketId },
        select: {
          id: true,
          ticketNumber: true,
          type: true,
          status: true,
          projectId: true,
          items: {
            select: {
              id: true,
              itemName: true,
              quantity: true,
              unit: true,
              stockItemId: true,
              status: true,
              categoryHint: true,
            },
            orderBy: { id: "asc" },
          },
        },
      });
      if (
        !ticket ||
        ticket.type !== TicketType.MATERIAL ||
        !LOGISTICS_PROCESSABLE_TICKET_STATUSES.includes(ticket.status)
      ) {
        throw new Error("Tiket material tidak lagi berada di antrean Logistik.");
      }
      const vendor = await transaction.vendor.findFirst({
        where: { id: payment.vendorId, isApproved: true },
        select: {
          id: true,
          name: true,
          bankName: true,
          bankAccount: true,
          bankHolder: true,
          bankAccounts: {
            select: {
              id: true,
              bankName: true,
              bankAccount: true,
              bankHolder: true,
              isPrimary: true,
            },
          },
        },
      });
      if (!vendor) {
        throw new Error("Vendor tidak ditemukan atau belum disetujui.");
      }
      const vendorBankAccount = resolveVendorBankAccount(
        vendor.bankAccounts,
        vendor,
        payment.vendorBankAccountId,
      );
      if (payment.vendorBankAccountId && !vendorBankAccount) {
        throw new Error("Rekening yang dipilih tidak terdaftar pada vendor ini.");
      }
      const selectedTicketItemIds = items
        .map((item) => item.ticketItemId)
        .filter((id): id is string => Boolean(id));
      if (
        new Set(selectedTicketItemIds).size !== selectedTicketItemIds.length
      ) {
        throw new Error("Item tiket yang sama tidak boleh dimasukkan lebih dari sekali.");
      }
      const ticketItemsById = new Map(
        ticket.items.map((item) => [item.id, item]),
      );
      if (
        items.some((inputItem) => {
          if (!inputItem.ticketItemId) return false;
          const ticketItem = ticketItemsById.get(inputItem.ticketItemId!);
          return ticketItem?.categoryHint === TicketCategoryHint.CONTRACT;
        })
      ) {
        throw new Error(
          "Item Kontrak Material Alam tidak dibuatkan PO reguler; catat melalui Surat Jalan Kontrak Curah.",
        );
      }
      if (
        items.some((inputItem) => {
          if (!inputItem.ticketItemId) return false;
          const ticketItem = ticketItemsById.get(inputItem.ticketItemId);
          const inputStockId =
            typeof inputItem.stockItemId === "string"
              ? inputItem.stockItemId.trim() || null
              : null;
          return (
            !ticketItem ||
            ticketItem.status !== FulfillmentStatus.PENDING ||
            (ticketItem.stockItemId &&
              inputStockId &&
              ticketItem.stockItemId !== inputStockId) ||
            ticketItem.itemName.trim() !== inputItem.itemName.trim() ||
            ticketItem.unit.trim() !== inputItem.unit.trim() ||
            ticketItem.quantity !== inputItem.quantity
          );
        })
      ) {
        throw new Error(
          "Nama, jumlah, dan satuan PO harus sesuai dengan item tiket yang masih menunggu pemenuhan.",
        );
      }
      const activeDirectPurchases =
        await transaction.directStockPurchase.findMany({
          where: {
            ticketId,
            status: DirectStockPurchaseStatus.PENDING_RECEIPT,
          },
          select: {
            purchaseNumber: true,
            items: { select: { stockItemId: true, itemName: true, unit: true } },
          },
        });
      const activeDirectPurchaseByItem = new Map<string, string>();
      const activeDirectPurchaseByStockItemId = new Map<string, string>();
      for (const purchase of activeDirectPurchases) {
        for (const item of purchase.items) {
          activeDirectPurchaseByStockItemId.set(
            item.stockItemId,
            purchase.purchaseNumber,
          );
          activeDirectPurchaseByItem.set(
            ticketStockItemKey(item.itemName, item.unit),
            purchase.purchaseNumber,
          );
        }
      }
      for (const item of items) {
        const inputStockId =
          typeof item.stockItemId === "string"
            ? item.stockItemId.trim() || null
            : null;
        const purchaseNumber =
          (inputStockId
            ? activeDirectPurchaseByStockItemId.get(inputStockId)
            : undefined) ??
          activeDirectPurchaseByItem.get(
            ticketStockItemKey(item.itemName, item.unit),
          );
        if (purchaseNumber) {
          throw new Error(
            `Item tiket ${item.itemName} (${item.unit}) masih ada dalam pesanan langsung ${purchaseNumber}. Selesaikan penerimaan pesanan tersebut sebelum membuat PO.`,
          );
        }
      }
      const requestedStockIds = [
        ...new Set(
          items
            .map((item) =>
              typeof item.stockItemId === "string" ? item.stockItemId.trim() : "",
            )
            .filter(Boolean),
        ),
      ];
      const selectedStockItems = requestedStockIds.length
        ? await transaction.stockItem.findMany({
            where: { id: { in: requestedStockIds } },
            select: { id: true, sku: true, name: true, unit: true },
          })
        : [];
      const selectedStockById = new Map(
        selectedStockItems.map((item) => [item.id, item]),
      );
      const normalizeCatalogValue = (value: string) =>
        value.trim().replace(/\s+/g, " ").toLocaleLowerCase("id-ID");
      if (
        items.some((item) => {
          const inputStockId =
            typeof item.stockItemId === "string"
              ? item.stockItemId.trim() || null
              : null;
          if (!inputStockId) {
            return !item.ticketItemId;
          }
          const stockItem = selectedStockById.get(inputStockId);
          if (!stockItem) return true;
          if (item.ticketItemId) return false;
          return (
            normalizeCatalogValue(stockItem.name) !==
              normalizeCatalogValue(item.itemName) ||
            normalizeCatalogValue(stockItem.unit) !==
              normalizeCatalogValue(item.unit)
          );
        })
      ) {
        throw new Error("Pilih barang katalog yang sesuai dengan rincian tiket.");
      }
      const publicCode = await generateAvailablePublicCode(transaction);
      const poNumber = await nextDocumentNumber(transaction, "PO");
      const poItems = items.map((item) => {
        const linkedTicketItem = item.ticketItemId
          ? ticketItemsById.get(item.ticketItemId)
          : undefined;
        const resolvedStockItemId =
          (typeof item.stockItemId === "string"
            ? item.stockItemId.trim() || null
            : null) ??
          linkedTicketItem?.stockItemId ??
          null;
        return {
          id: randomUUID(),
          ticketItemId: item.ticketItemId,
          stockItemId: resolvedStockItemId,
          itemCode: resolvedStockItemId
            ? (selectedStockById.get(resolvedStockItemId)?.sku ?? null)
            : null,
          itemName: item.itemName.trim(),
          quantity: item.quantity,
          unit: item.unit.trim(),
          unitPrice: item.unitPrice,
          totalPrice: item.quantity * item.unitPrice,
        };
      });
      const vendorHasTransferDetails = Boolean(vendorBankAccount);
      const paymentMethod = vendorHasTransferDetails
        ? POPaymentMethod.TRANSFER
        : POPaymentMethod.CASH;
      const purchaseOrder = await transaction.purchaseOrder.create({
        data: {
          publicCode,
          poNumber,
          vendorId: vendor.id,
          vendorName: vendor.name,
          paymentMethod,
          paymentBankName: vendorHasTransferDetails
            ? vendorBankAccount?.bankName
            : null,
          paymentAccountNumber: vendorHasTransferDetails
            ? vendorBankAccount?.bankAccount
            : null,
          paymentAccountName: vendorHasTransferDetails
            ? vendorBankAccount?.bankHolder
            : null,
          paymentTerms: [
            `Pembelian untuk tiket ${ticket.ticketNumber}`,
            payment.paymentTerms?.trim(),
          ]
            .filter(Boolean)
            .join(" - "),
          includeTax: payment.includeTax ?? false,
          status: POStatus.PENDING_FINANCE_REVIEW,
          createdById: session.user.id,
          projectId: ticket.projectId ?? null,
          ticketId,
          items: {
            create: poItems.map((item) => ({
              id: item.id,
              itemCode: item.itemCode,
              stockItemId: item.stockItemId,
              itemName: item.itemName,
              quantity: item.quantity,
              unit: item.unit,
              unitPrice: item.unitPrice,
              totalPrice: item.totalPrice,
            })),
          },
        },
        select: { publicCode: true, poNumber: true },
      });
      for (const item of poItems) {
        if (!item.ticketItemId) continue;
        await transaction.ticketItem.update({
          where: { id: item.ticketItemId },
          data: {
            status: FulfillmentStatus.PROCESSED_TO_PO,
            categoryHint: TicketCategoryHint.PURCHASE,
            ...(item.stockItemId ? { stockItemId: item.stockItemId } : {}),
            poItemId: item.id,
          },
        });
      }
      await syncTicketStatus(transaction, ticketId);
      await sendNotification({
        roleTarget: UserRole.FINANCE,
        title: "PO Menunggu Verifikasi",
        message: `PO #${purchaseOrder.poNumber} Butuh Pemeriksaan (Checked By).`,
        actionUrl: `/apps/finance?tab=check&openSheet=${encodeURIComponent(publicCode)}`,
        type: NotificationType.APPROVAL,
        database: transaction,
      });
      await transaction.ticketAuditLog.create({
        data: {
          id: randomUUID(),
          ticketId,
          userId: session.user.id,
          action: "LOGISTICS_PO_CREATED",
          notes: `PO ${purchaseOrder.poNumber} dibuat untuk pembelian material; menunggu pemeriksaan Finance dan persetujuan Direktur.`,
        },
      });
      return purchaseOrder;
    });

    revalidatePath("/apps/tickets");
    revalidatePath("/apps/logistics");
    revalidatePath("/apps/orders");
    revalidatePath(`/d/${created.publicCode}`);
    return {
      success: true,
      message: `PO ${created.poNumber} dibuat dan menunggu pemeriksaan Finance serta persetujuan Direktur.`,
      purchaseNumber: created.poNumber,
      documentNumber: created.poNumber,
      publicCode: created.publicCode,
    };
  } catch (error) {
    console.error("Logistics Purchase Order creation failed:", error);
    return actionFailure(
      error instanceof Error
        ? error.message
        : "PO gagal dibuat. Periksa rincian tiket dan coba kembali.",
    );
  }
}

async function createWarehouseDeliveryOrder(
  ticketId: string,
  logisticsUserId: string,
  logisticsUserName: string,
  externalDelivery?: {
    vehicleDocumentNumber: string;
    vehiclePlate: string;
    driverName: string;
    driverIdentityNumber: string;
    driverPhone: string;
  },
  selectedTicketItemIds?: string[],
  moverAssigneeId?: string,
  vehicleId?: string,
): Promise<TicketActionResult> {
  try {
    const result = await prisma.$transaction(async (transaction) => {
      await lockTicketFulfillment(transaction, ticketId);
      await lockTicketDeliveryOrderCreation(transaction);

      const ticket = await transaction.ticket.findUnique({
        where: { id: ticketId },
        select: {
          id: true,
          ticketNumber: true,
          title: true,
          type: true,
          status: true,
          isApprovedByDirector: true,
          projectId: true,
          requesterId: true,
          requester: { select: { name: true } },
          moverAssignee: { select: { id: true, name: true } },
          purchaseOrders: {
            where: {
              status: POStatus.APPROVED,
              paidAt: { not: null },
            },
            orderBy: { createdAt: "desc" },
            select: { id: true, poNumber: true, paidAt: true },
          },
          items: {
            select: {
              id: true,
              itemName: true,
              quantity: true,
              unit: true,
              stockItemId: true,
              doItemId: true,
              status: true,
              categoryHint: true,
              poItem: {
                select: {
                  itemCode: true,
                  po: {
                    select: {
                      id: true,
                      poNumber: true,
                      status: true,
                      paidAt: true,
                    },
                  },
                },
              },
            },
            orderBy: { id: "asc" },
          },
        },
      });
      if (!ticket || ticket.type !== TicketType.MATERIAL) {
        throw new Error("Tiket material tidak ditemukan.");
      }
      if (!LOGISTICS_PROCESSABLE_TICKET_STATUSES.includes(ticket.status)) {
        throw new Error(
          "Tiket material tidak berada di antrean Logistik untuk penerbitan DO.",
        );
      }
      const paidPurchaseOrders = ticket.purchaseOrders;
      const selectedItems = selectedTicketItemIds
        ? ticket.items.filter((item) =>
            selectedTicketItemIds.includes(item.id),
          )
        : ticket.items.filter(
            (item) =>
              item.categoryHint !== TicketCategoryHint.CONTRACT &&
              item.doItemId === null &&
              item.status !== FulfillmentStatus.PROCESSED_TO_DO &&
              (item.status === FulfillmentStatus.PENDING ||
                (item.status === FulfillmentStatus.PROCESSED_TO_PO &&
                  (item.poItem?.po
                    ? item.poItem.po.status === POStatus.APPROVED &&
                      item.poItem.po.paidAt !== null
                    : paidPurchaseOrders.length > 0))),
          );
      const paidPurchaseOrder =
        selectedItems
          .map((item) => item.poItem?.po)
          .find(
            (po) =>
              po && po.status === POStatus.APPROVED && po.paidAt !== null,
          ) ??
        paidPurchaseOrders[0] ??
        null;
      const hasPaidPurchaseOrder =
        !selectedTicketItemIds &&
        Boolean(paidPurchaseOrder) &&
        selectedItems.some(
          (item) => item.status === FulfillmentStatus.PROCESSED_TO_PO,
        );
      if (
        selectedItems.some(
          (item) => item.categoryHint === TicketCategoryHint.CONTRACT,
        )
      ) {
        throw new Error(
          "Item Kontrak Material Alam tidak dipenuhi dari stok gudang; catat melalui Surat Jalan Kontrak Curah.",
        );
      }
      if (
        selectedTicketItemIds &&
        (selectedItems.length !== selectedTicketItemIds.length ||
          selectedItems.some(
            (item) =>
              item.status !== FulfillmentStatus.PENDING ||
              item.doItemId !== null,
          ))
      ) {
        throw new Error(
          "Sebagian item sudah diproses. Muat ulang tiket.",
        );
      }
      const existingOrder = await transaction.deliveryOrder.findFirst({
        where: { ticketId },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          publicCode: true,
          doNumber: true,
          poId: true,
          deliveryMethod: true,
        },
      });
      if (existingOrder && !selectedTicketItemIds && selectedItems.length === 0) {
        if (paidPurchaseOrder && !existingOrder.poId) {
          await transaction.deliveryOrder.update({
            where: { id: existingOrder.id },
            data: { poId: paidPurchaseOrder.id },
          });
        }
        const syncResult = await syncTicketStatus(
          transaction,
          ticketId,
          existingOrder.deliveryMethod === DODeliveryMethod.EXPEDITION
            ? TicketStatus.IN_TRANSIT
            : TicketStatus.ASSIGNED_TO_MOVER,
        );
        if (syncResult.statusChanged) {
          await transaction.ticketAuditLog.create({
            data: {
              id: randomUUID(),
              ticketId,
              userId: logisticsUserId,
              action: "LOGISTICS_READY_WAREHOUSE",
              notes:
                existingOrder.deliveryMethod === DODeliveryMethod.EXPEDITION
                  ? `DO ${existingOrder.doNumber} ditemukan; tiket menunggu kedatangan ekspedisi.`
                  : `DO ${existingOrder.doNumber} ditemukan; tiket diteruskan ke Mover tanpa membuat DO atau mengurangi stok lagi.`,
            },
          });
        }
        return {
          ...existingOrder,
          moverAssigneeId: null,
          message: `DO ${existingOrder.doNumber} sudah ada. Tiket dilanjutkan menggunakan DO tersebut tanpa membuat dokumen atau mengurangi stok lagi.`,
          pushRecipientId: null,
          pushTicketNumber: "",
          pushTicketTitle: "",
        };
      }
      if (selectedItems.length === 0) {
        throw new Error("Tidak ada item yang dapat dipenuhi dari stok.");
      }
      if (
        !selectedTicketItemIds &&
        selectedItems.some((item) =>
          hasPaidPurchaseOrder
            ? item.status !== FulfillmentStatus.PENDING &&
              item.status !== FulfillmentStatus.PROCESSED_TO_PO
            : item.status !== FulfillmentStatus.PENDING,
        )
      ) {
        throw new Error(
          "Sebagian item belum siap diterbitkan Delivery Order.",
        );
      }
      if (
        !LOGISTICS_PROCESSABLE_TICKET_STATUSES.includes(ticket.status)
      ) {
        throw new Error("Tiket tidak lagi berada di antrean Logistik.");
      }
      const selectedMover = moverAssigneeId
        ? await transaction.user.findFirst({
            where: {
              id: moverAssigneeId,
              role: UserRole.MOVER,
              isActive: true,
            },
            select: { id: true, name: true },
          })
        : ticket.moverAssignee;
      const isNewMoverAssignment =
        !hasPaidPurchaseOrder &&
        Boolean(
          selectedMover && ticket.moverAssignee?.id !== selectedMover.id,
        );
      if (moverAssigneeId && !selectedMover) {
        throw new Error("Mover tidak ditemukan atau sudah tidak aktif.");
      }
      if (!hasPaidPurchaseOrder && !selectedMover) {
        throw new Error("Pilih Mover sebelum menerbitkan DO.");
      }
      if (!hasPaidPurchaseOrder && !isBoundedText(vehicleId ?? "", 64)) {
        throw new Error("Pilih kendaraan master sebelum menerbitkan DO.");
      }
      if (
        moverAssigneeId &&
        selectedMover &&
        ticket.moverAssignee?.id !== selectedMover.id
      ) {
        await transaction.ticket.update({
          where: { id: ticketId },
          data: { moverAssigneeId: selectedMover.id },
        });
      }
      if (
        hasPaidPurchaseOrder &&
        (!externalDelivery ||
          externalDelivery.vehicleDocumentNumber.trim().length > 80 ||
          !/^[A-Za-z0-9./ -]{3,40}$/.test(externalDelivery.vehiclePlate.trim()) ||
          externalDelivery.driverName.trim().length < 2 ||
          externalDelivery.driverName.trim().length > 180 ||
          (Boolean(externalDelivery.driverIdentityNumber.trim()) &&
            !/^\d{8,20}$/.test(externalDelivery.driverIdentityNumber.trim())) ||
          (Boolean(externalDelivery.driverPhone.trim()) &&
            !/^[+()\d\s.-]{6,32}$/.test(externalDelivery.driverPhone.trim())))
      ) {
        throw new Error(
          "Lengkapi plat nomor dan nama driver ekspedisi dengan benar.",
        );
      }
      const selectedVehicle =
        !hasPaidPurchaseOrder && vehicleId
          ? await transaction.vehicle.findFirst({
              where: {
                id: vehicleId,
                status: "AVAILABLE",
                odometerInitialized: true,
                deliveryOrders: {
                  none: {
                    status: { in: [DOStatus.PENDING, DOStatus.IN_TRANSIT] },
                  },
                },
              },
              select: {
                id: true,
                plateNumber: true,
              },
            })
          : null;
      if (!hasPaidPurchaseOrder && !selectedVehicle) {
        throw new Error(
          "Kendaraan tidak tersedia atau KM awal belum diinisialisasi.",
        );
      }
      const stockItems = await transaction.stockItem.findMany({
        select: {
          id: true,
          sku: true,
          name: true,
          unit: true,
          stockQuantity: true,
          unitPrice: true,
        },
      });
      const stockEvaluation = evaluateWarehouseStock(selectedItems, stockItems);
      if (!stockEvaluation.available) {
        throw new Error(stockEvaluation.message);
      }
      const reservations = stockEvaluation.reservations;

      const publicCode = await generateAvailablePublicCode(transaction);
      const doNumber = await nextDocumentNumber(transaction, "DO");
      const deliveryOrder = await transaction.deliveryOrder.create({
        data: {
          publicCode,
          doNumber,
          ticketId,
          poId: hasPaidPurchaseOrder ? paidPurchaseOrder?.id : undefined,
          createdById: logisticsUserId,
          deliveryMethod: hasPaidPurchaseOrder
            ? DODeliveryMethod.EXPEDITION
            : DODeliveryMethod.INTERNAL_MOVER,
          vehicleDocumentNumber: externalDelivery?.vehicleDocumentNumber.trim(),
          vehiclePlate: externalDelivery?.vehiclePlate.trim(),
          driverName: hasPaidPurchaseOrder
            ? externalDelivery!.driverName.trim()
            : selectedMover!.name,
          vehicleId: selectedVehicle?.id,
          vehiclePlateNumber: selectedVehicle?.plateNumber,
          driverIdentityNumber: externalDelivery?.driverIdentityNumber.trim(),
          driverPhone: externalDelivery?.driverPhone.trim(),
          receiverName: hasPaidPurchaseOrder
            ? logisticsUserName
            : ticket.requester.name,
          status: hasPaidPurchaseOrder ? DOStatus.IN_TRANSIT : DOStatus.PENDING,
        },
        select: { id: true, publicCode: true, doNumber: true },
      });
      if (selectedVehicle) {
        const reserved = await transaction.vehicle.updateMany({
          where: {
            id: selectedVehicle.id,
            status: "AVAILABLE",
            odometerInitialized: true,
          },
          data: { status: "RESERVED" },
        });
        if (reserved.count !== 1) {
          throw new Error("Kendaraan baru saja ditugaskan. Pilih kendaraan lain.");
        }
      }
      for (const item of selectedItems) {
        const doItem = await transaction.dOItem.create({
          data: {
            id: randomUUID(),
            doId: deliveryOrder.id,
            itemCode:
              item.poItem?.itemCode ??
              stockEvaluation.itemCodesByTicketItemId.get(item.id) ??
              null,
            itemName: item.itemName,
            qtyOrdered: item.quantity,
            qtyDelivered: item.quantity,
            unit: item.unit,
          },
          select: { id: true },
        });
        await transaction.ticketItem.update({
          where: { id: item.id },
          data: {
            doItemId: doItem.id,
            status: FulfillmentStatus.PROCESSED_TO_DO,
          },
        });
      }
      for (const reservation of reservations.values()) {
        const updated = await transaction.stockItem.updateMany({
          where: {
            id: reservation.stockItemId,
            stockQuantity: {
              gte: scaledIntegerFromDecimal(reservation.quantity),
            },
          },
          data: {
            stockQuantity: {
              decrement: scaledIntegerFromDecimal(reservation.quantity),
            },
          },
        });
        if (updated.count !== 1) {
          throw new Error(warehouseInsufficientMessage);
        }
        await transaction.stockMovement.create({
          data: {
            projectId: ticket.projectId,
            stockItemId: reservation.stockItemId,
            type: "OUT",
            materialName: reservation.name,
            quantity: scaledIntegerFromDecimal(reservation.quantity),
            unit: reservation.unit,
            totalCost: scaledIntegerFromDecimal(
              new Prisma.Decimal(reservation.quantity)
                .mul(reservation.unitPrice)
                .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
            ),
            reference: doNumber,
            notes: `Pemenuhan tiket ${ticket.ticketNumber} melalui DO ${doNumber}.`,
            createdById: logisticsUserId,
          },
        });
      }
      await syncTicketStatus(
        transaction,
        ticketId,
        hasPaidPurchaseOrder
          ? TicketStatus.IN_TRANSIT
          : TicketStatus.ASSIGNED_TO_MOVER,
      );
      await transaction.ticketAuditLog.create({
        data: {
          id: randomUUID(),
          ticketId,
          userId: logisticsUserId,
          action: "LOGISTICS_READY_WAREHOUSE",
          notes: hasPaidPurchaseOrder
            ? `DO ${deliveryOrder.doNumber} diterbitkan untuk pengiriman ekspedisi dari PO ${paidPurchaseOrder.poNumber}; stok gudang dicadangkan.`
            : `DO ${deliveryOrder.doNumber} diterbitkan; stok gudang dicadangkan dan tiket ditugaskan kepada ${selectedMover!.name}.`,
        },
      });
      if (!hasPaidPurchaseOrder && selectedMover) {
        await sendNotification({
          userId: selectedMover.id,
          title: "Tugas Pengiriman DO Baru",
          message: `${ticket.ticketNumber} · DO ${deliveryOrder.doNumber} (${ticket.title}) siap Anda kirim ke lokasi.`,
          actionUrl: "/apps/logistics",
          type: NotificationType.APPROVAL,
          database: transaction,
        });
      }
      if (ticket.requesterId !== logisticsUserId) {
        await sendNotification({
          userId: ticket.requesterId,
          title: "DO Pengiriman Diterbitkan",
          message: `${ticket.ticketNumber} · DO ${deliveryOrder.doNumber} telah diterbitkan (${hasPaidPurchaseOrder ? "ekspedisi" : `Mover: ${selectedMover!.name}`}).`,
          actionUrl: `/apps/tickets?openSheet=${encodeURIComponent(ticketId)}`,
          type: NotificationType.INFO,
          database: transaction,
        });
      }
      return {
        ...deliveryOrder,
        moverAssigneeId: !hasPaidPurchaseOrder ? selectedMover?.id ?? null : null,
        message: hasPaidPurchaseOrder
          ? `DO ${deliveryOrder.doNumber} diterbitkan untuk pengiriman ekspedisi. Stok dicadangkan.`
          : `DO ${deliveryOrder.doNumber} diterbitkan. Stok dicadangkan dan tiket diteruskan ke ${selectedMover!.name}.`,
        pushRecipientId: isNewMoverAssignment ? selectedMover?.id ?? null : null,
        pushTicketNumber: ticket.ticketNumber,
        pushTicketTitle: ticket.title,
      };
    });

    if (result.moverAssigneeId && result.id) {
      await connectToMongoDB();
      await DeliveryOrder.updateOne(
        { _id: result.id },
        { $set: { moverAssigneeId: result.moverAssigneeId } },
      );
    }

    if (result.pushRecipientId) {
      try {
        await sendPushNotification(result.pushRecipientId, {
          title: "Tiket baru ditugaskan kepada Anda",
          body: `${result.pushTicketNumber} · ${result.pushTicketTitle}`,
          url: "/apps/tickets",
        });
      } catch (error) {
        console.error("New ticket assignment push notification failed:", error);
      }
    }

    revalidatePath("/apps/tickets");
    revalidatePath("/apps/logistics");
    revalidatePath("/apps/orders");
    revalidatePath(`/d/${result.publicCode}`);
    return {
      success: true,
      message: result.message,
      documentNumber: result.doNumber,
      publicCode: result.publicCode,
    };
  } catch (error) {
    console.error("Warehouse Delivery Order creation failed:", error);
    if (
      error instanceof Error &&
      error.message === warehouseInsufficientMessage
    ) {
      return {
        ...actionFailure(warehouseInsufficientMessage),
        fallbackRequired: true,
      };
    }
    return actionFailure(
      error instanceof Error
        ? error.message
        : "DO gagal diterbitkan. Periksa stok dan data Mover.",
    );
  }
}

export async function processFinancePayment(
  ticketId: string,
  proof: FinancePaymentProofInput,
  transferDestination: string,
  financeAccountId: string,
  paymentType: PaymentType = PaymentType.FULL_PAYMENT,
  requestedPaymentAmount?: number,
  paymentMethod?: POPaymentMethod,
  poId?: string,
  proofDocType?: string,
): Promise<TicketActionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return actionFailure("Silakan masuk untuk memproses pembayaran.");
  }
  if (!canOperateFinanceActions(session.user.role)) {
    return actionFailure("Hanya Keuangan atau Wakil Direktur yang dapat menyelesaikan pembayaran.");
  }
  if (
    (!isBoundedText(transferDestination, 300) &&
      paymentMethod !== POPaymentMethod.CASH) ||
    !isBoundedText(financeAccountId, 100) ||
    (paymentMethod !== undefined &&
      !Object.values(POPaymentMethod).includes(paymentMethod))
  ) {
    return actionFailure(
      "Keterangan tujuan transfer dan buku bank/kas sumber wajib dipilih.",
    );
  }
  if (
    !isValidFinancePaymentProofInput(proof) ||
    !Object.values(PaymentType).includes(paymentType)
  ) {
    return actionFailure("Jenis pembayaran atau bukti transfer tidak valid.");
  }
  if (
    paymentType !== PaymentType.FULL_PAYMENT &&
    (!Number.isFinite(requestedPaymentAmount) ||
      requestedPaymentAmount! <= 0)
  ) {
    return actionFailure("Nominal pembayaran sebagian harus lebih besar dari nol.");
  }

  let receiptUrls: string[] = [];
  let newlyUploadedProofUrls: string[] = [];
  let receiptUrl: string;
  try {
    await connectToMongoDB();
    const ticketBeforeUpload = await Ticket.findById(ticketId)
      .select({ projectId: 1, requestPaymentMethod: 1 })
      .lean();
    const effectivePaymentMethod =
      paymentMethod ?? ticketBeforeUpload?.requestPaymentMethod;
    const storedProofs = await storeFinancePaymentProofs(proof, {
      projectId:
        typeof ticketBeforeUpload?.projectId === "string" &&
        ticketBeforeUpload.projectId.trim()
          ? ticketBeforeUpload.projectId.trim()
          : null,
      kind: normalizeFinanceAssetKind(
        proofDocType,
        effectivePaymentMethod === POPaymentMethod.CASH ? "KWT" : "BKT",
      ),
      entityType: "Ticket",
      entityId: ticketId,
      ticketId,
      uploadedById: session.user.id,
    });
    receiptUrls = storedProofs.urls;
    newlyUploadedProofUrls = storedProofs.newlyUploadedUrls;
    receiptUrl = receiptUrls[0];
  } catch (error) {
    return actionFailure(
      error instanceof Error ? error.message : "File bukti gagal diproses.",
    );
  }

  let paidProjectId: string | null = null;
  try {
    const mongoose = await connectToMongoDB();
    await mongoose.connection.transaction(async (mongoSession) => {
      const now = new Date();
      const ticket = await Ticket.findById(ticketId)
        .session(mongoSession)
        .lean();
      if (!ticket) throw new Error("Tiket tidak ditemukan.");
      paidProjectId =
        typeof ticket.projectId === "string" && ticket.projectId.trim()
          ? ticket.projectId.trim()
          : null;
      const requester = await User.findById(ticket.requesterId)
        .select({ role: 1, name: 1 })
        .session(mongoSession)
        .lean();
      if (!requester) throw new Error("Pemohon tiket tidak ditemukan.");
      const isPaymentEligibleTicketStatus: TicketStatus[] = [
        TicketStatus.APPROVED_DIR,
        TicketStatus.WAITING_FINANCE_PAYMENT,
        TicketStatus.PROCESSED_FINANCE,
        TicketStatus.PROCESSED_LOGISTIC,
        TicketStatus.ASSIGNED_TO_MOVER,
        TicketStatus.IN_TRANSIT,
        TicketStatus.COMPLETED,
      ];
      if (!isPaymentEligibleTicketStatus.includes(ticket.status as TicketStatus)) {
        throw new Error("Tiket belum siap dibayar atau statusnya sudah berubah.");
      }

      const isAPHRequest = ticket.requestCategory === TicketRequestCategory.APH;
      const internalFundingCategories: TicketRequestCategory[] = [
        TicketRequestCategory.REIMBURSEMENT,
        TicketRequestCategory.KASBON,
        TicketRequestCategory.OPERATING_EXPENSE,
      ];
      const isInternalFundingRequest =
        ticket.requestCategory !== null &&
        internalFundingCategories.includes(
          ticket.requestCategory as TicketRequestCategory,
        );
      // Pemanggil lama (mis. modal tanpa pilihan metode) tidak mengirim paymentMethod:
      // pakai metode yang diajukan pada tiket, atau Transfer sebagai default.
      const resolvedPaymentMethod: POPaymentMethod | undefined =
        isInternalFundingRequest
          ? (paymentMethod ??
            (ticket.requestPaymentMethod as POPaymentMethod | null | undefined) ??
            POPaymentMethod.TRANSFER)
          : paymentMethod;
      if (
        isInternalFundingRequest &&
        ((resolvedPaymentMethod !== POPaymentMethod.CASH &&
          resolvedPaymentMethod !== POPaymentMethod.TRANSFER) ||
          paymentType !== PaymentType.FULL_PAYMENT ||
          (ticket.status !== TicketStatus.WAITING_FINANCE_PAYMENT &&
            ticket.status !== TicketStatus.APPROVED_DIR &&
            ticket.status !== TicketStatus.PROCESSED_FINANCE))
      ) {
        throw new Error(
          "Pengajuan internal hanya dapat dibayar lunas dengan metode Cash atau Transfer setelah disetujui Direktur.",
        );
      }
      if (
        isAPHRequest &&
        ticket.requestPaymentMethod !== POPaymentMethod.CASH &&
        ticket.requestPaymentMethod !== POPaymentMethod.TRANSFER
      ) {
        throw new Error("Metode pembayaran APH tidak valid.");
      }

      const normalizedTargetPoId = poId?.trim() || null;
      const approvedOrderDocuments = await PurchaseOrder.find({
        ticketId,
        status: POStatus.APPROVED,
      })
        .sort({ createdAt: -1 })
        .session(mongoSession)
        .lean();
      let orderDocument: (typeof approvedOrderDocuments)[number] | null = null;
      if (normalizedTargetPoId) {
        orderDocument =
          approvedOrderDocuments.find(
            (doc) =>
              String(doc._id) === normalizedTargetPoId ||
              doc.publicCode === normalizedTargetPoId,
          ) ?? null;
        if (!orderDocument) {
          throw new Error(
            "Purchase Order pada tiket ini tidak ditemukan atau belum disetujui.",
          );
        }
      } else if (approvedOrderDocuments.length > 0) {
        const unpaidApprovedDocs = approvedOrderDocuments.filter(
          (doc) => !doc.paidAt,
        );
        orderDocument =
          unpaidApprovedDocs.find((doc) => Boolean(doc.vendorInvoiceUrl)) ??
          unpaidApprovedDocs[0] ??
          approvedOrderDocuments[0];
      }
      if (orderDocument?.paidAt) {
        throw new Error(
          `PO ${orderDocument.poNumber ?? ""} sudah dibayar lunas.`,
        );
      }
      const order = orderDocument
        ? {
            id: String(orderDocument._id),
            poNumber: orderDocument.poNumber ?? "",
            status: orderDocument.status,
            includeTax: Boolean(orderDocument.includeTax),
            vendorName: orderDocument.vendorName ?? "",
            paymentTerms: orderDocument.paymentTerms ?? null,
            vendorInvoiceUrl: orderDocument.vendorInvoiceUrl ?? null,
            items: await POItem.find({ poId: String(orderDocument._id) })
              .sort({ _id: 1 })
              .session(mongoSession)
              .lean(),
          }
        : null;
      const invoice = order
        ? await Invoice.findOne({ poId: order.id })
            .sort({ createdAt: -1 })
            .session(mongoSession)
            .lean()
        : null;
      if (order && !order.status) {
        throw new Error("PO belum disetujui Direktur.");
      }
      // Mongoose membaca nilai mentah DB (@map Prisma), mis. "DIRECTUR"/"KEUANGAN".
      const isDirectAPHRequest =
        isAPHRequest &&
        [
          "DIRECTOR",
          "DIRECTUR",
          "DEPUTY_DIRECTOR",
          "WAKIL_DIRECTUR",
          "FINANCE",
          "KEUANGAN",
        ].includes(String(requester.role));
      if (!order && !ticket.isApprovedByDirector && !isDirectAPHRequest) {
        throw new Error(
          "Tiket tanpa PO wajib disetujui Direktur sebelum pembayaran.",
        );
      }
      if (
        ticket.type === TicketType.MATERIAL &&
        !order &&
        ticket.requestCategory !== TicketRequestCategory.SHIPPING_COST &&
        !ticket.purchaseReceiptUrl
      ) {
        throw new Error("Tiket material belum memiliki bukti pembelian dari Logistik.");
      }
      const activePoCount = order
        ? await PurchaseOrder.countDocuments({
            ticketId,
            status: { $nin: [POStatus.REJECTED, POStatus.CANCELLED] },
          }).session(mongoSession)
        : 0;
      if (
        order &&
        !order.vendorInvoiceUrl &&
        !invoice &&
        (activePoCount > 1 || !ticket.purchaseReceiptUrl)
      ) {
        throw new Error(
          activePoCount > 1
            ? `Logistik harus mengunggah invoice/bon khusus untuk PO ${order.poNumber} sebelum pembayaran.`
            : "Logistik harus mengunggah invoice/bon sebelum pembayaran PO.",
        );
      }
      const rawInvoiceTotal = order
        ? invoice?.grandTotal ??
          Math.round(
            order.items.reduce((sum, item) => sum + item.totalPrice, 0) *
              (order.includeTax ? 1.11 : 1) *
              100,
          ) / 100
        : ticket.requestedAmount ??
          (ticket.totalAmount
            ? decimalFromScaledInteger(ticket.totalAmount).toNumber()
            : 0);
      const establishedTicketNominal =
        !order &&
        (!Number.isFinite(rawInvoiceTotal) || rawInvoiceTotal <= 0) &&
        Number.isFinite(requestedPaymentAmount) &&
        requestedPaymentAmount! > 0
          ? Math.round(requestedPaymentAmount! * 100) / 100
          : null;
      const invoiceTotal = establishedTicketNominal ?? rawInvoiceTotal;
      if (!Number.isFinite(invoiceTotal) || invoiceTotal <= 0) {
        throw new Error("Total tagihan tiket tidak valid.");
      }
      if (
        isInternalFundingRequest &&
        (!ticket.isApprovedByDirector ||
          paymentType !== PaymentType.FULL_PAYMENT ||
          (resolvedPaymentMethod === POPaymentMethod.TRANSFER &&
            !isBoundedText(transferDestination, 300)))
      ) {
        throw new Error(
          "Pengajuan internal harus disetujui Direktur dan dibayar lunas; tujuan transfer wajib diisi untuk pembayaran transfer.",
        );
      }
      const effectiveTransferDestination =
        isInternalFundingRequest && resolvedPaymentMethod === POPaymentMethod.CASH
          ? "Tunai"
          : transferDestination.trim();
      const previousPayments = await PaymentTransaction.find({
        status: PaymentStatus.PAID,
        ...(order ? { poId: order.id } : { ticketId }),
      })
        .session(mongoSession)
        .select({ amount: 1 })
        .lean();
      const paidAmount = previousPayments.reduce(
        (sum, payment) => sum + payment.amount,
        0,
      );
      if (
        paymentType === PaymentType.DOWN_PAYMENT &&
        previousPayments.length > 0
      ) {
        throw new Error("DP hanya dapat digunakan pada pembayaran pertama.");
      }
      const { amount, remainingAfter: newRemaining, isFullyPaid } =
        allocatePaymentAmount(
          invoiceTotal,
          paidAmount,
          paymentType,
          requestedPaymentAmount,
        );
      await Ticket.updateOne(
        { _id: ticketId },
        { $set: { updatedAt: now } },
        { session: mongoSession },
      );

      let confirmationOrderNumber: string | null = null;
      let confirmationPublicCode: string | null = null;
      if (order) {
        const year = now.getFullYear();
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const sequence = await DocumentNumberSequence.findOneAndUpdate(
            { kind: "KO", year },
            {
              $inc: { value: 1 },
              $setOnInsert: { _id: randomUUID() },
            },
            { upsert: true, new: true, session: mongoSession },
          );
          if (!sequence) throw new Error("Nomor KO gagal dibuat.");
          const candidate = `SPE-${new Intl.NumberFormat("id-ID", {
            maximumFractionDigits: 0,
          }).format(sequence.value)}/KO/${year}`;
          const [existingPayment, existingConfirmation] = await Promise.all([
            PaymentTransaction.exists({
              confirmationOrderNumber: candidate,
            }).session(mongoSession),
            OrderConfirmation.exists({ koNumber: candidate }).session(mongoSession),
          ]);
          if (!existingPayment && !existingConfirmation) {
            confirmationOrderNumber = candidate;
            break;
          }
        }
        if (!confirmationOrderNumber) {
          throw new Error("Nomor KO unik tidak dapat dibuat.");
        }
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const candidate = generateRandomCode();
          if (!(await OrderConfirmation.exists({ publicCode: candidate }).session(mongoSession))) {
            confirmationPublicCode = candidate;
            break;
          }
        }
        if (!confirmationPublicCode) {
          throw new Error("Kode KO unik tidak dapat dibuat.");
        }
      }

      const paymentId = randomUUID();
      await PaymentTransaction.create(
        [
          {
            _id: paymentId,
            ...(order ? { poId: order.id } : { ticketId }),
            confirmationOrderNumber,
            paymentType,
            amount,
            transferDestination: effectiveTransferDestination,
            status: PaymentStatus.PAID,
            processedById: session.user.id,
            proofOfTransferUrl: receiptUrl,
            additionalProofUrls: receiptUrls.slice(1),
            proofEditDisabledUrls: receiptUrls,
            paidAt: now,
            createdAt: now,
          },
        ],
        { session: mongoSession },
      );
      const financeAccount = await FinanceAccount.findOneAndUpdate(
        { _id: financeAccountId, balance: { $gte: amount } },
        { $inc: { balance: -amount } },
        { new: true, session: mongoSession },
      ).select({ _id: 1 });
      if (!financeAccount) {
        const exists = await FinanceAccount.exists({
          _id: financeAccountId,
        }).session(mongoSession);
        throw new Error(
          exists
            ? "Saldo buku bank/kas tidak mencukupi."
            : "Buku bank/kas sumber pembayaran tidak ditemukan.",
        );
      }
      const isHouseRentalTicket =
        ticket.ticketType === HOUSE_RENTAL_REQUEST_TYPE;
      const isVehicleRentalTicket =
        ticket.ticketType === VEHICLE_RENTAL_REQUEST_TYPE;
      const isRentalSyncTicket = isHouseRentalTicket || isVehicleRentalTicket;
      const cashflowId = randomUUID();
      await Cashflow.create(
        [
          {
            _id: cashflowId,
            type: "OUT",
            amount,
            sourceDesc: `Pembayaran ${order?.poNumber ?? ticket.ticketNumber} · ${ticket.title}`,
            projectId: ticket.projectId,
            paymentMethod:
              isInternalFundingRequest
                ? resolvedPaymentMethod === POPaymentMethod.CASH
                  ? "CASH"
                  : "TRANSFER"
                : ticket.requestPaymentMethod === POPaymentMethod.CASH
                  ? "CASH"
                  : "TRANSFER",
            proofUrl: receiptUrl,
            accountId: financeAccountId,
            recordedBy: session.user.id,
            paymentTransactionId: paymentId,
            ...(isRentalSyncTicket
              ? {
                  category: "SEWA",
                  expenseType: isHouseRentalTicket
                    ? "RUMAH_SEWA"
                    : "KENDARAAN_SEWA",
                }
              : {}),
            createdAt: now,
          },
        ],
        { session: mongoSession },
      );

      if (isFullyPaid && isRentalSyncTicket) {
        const rentalDetails = (
          ticket as {
            rentalDetails?: {
              rentalType?: string | null;
              usageScope?: string | null;
              assetName?: string | null;
              propertyAddress?: string | null;
              landlordName?: string | null;
              landlordPhone?: string | null;
              occupantCount?: number | null;
              codeOrPlate?: string | null;
              periodType?: string | null;
              startDate?: Date | string | null;
              endDate?: Date | string | null;
              duration?: number | null;
            } | null;
          }
        ).rentalDetails;
        const rentalType = isHouseRentalTicket ? "HOUSE" : "VEHICLE";
        const usageScope = isHouseRentalTicket
          ? "PROJECT"
          : rentalDetails?.usageScope === "OPERATIONAL"
            ? "OPERATIONAL"
            : "PROJECT";
        const effectiveRentalProjectId = isHouseRentalTicket
          ? (ticket.projectId ?? null)
          : usageScope === "OPERATIONAL"
            ? null
            : (ticket.projectId ?? null);
        const rentalDuration =
          typeof rentalDetails?.duration === "number" &&
          Number.isFinite(rentalDetails.duration) &&
          rentalDetails.duration > 0
            ? rentalDetails.duration
            : 1;
        const totalCostScaled = scaledIntegerFromDecimal(invoiceTotal);
        const ratePerPeriodScaled = scaledIntegerFromDecimal(
          Math.round((invoiceTotal / rentalDuration) * 100) / 100,
        );
        const parsedStart = rentalDetails?.startDate
          ? new Date(rentalDetails.startDate)
          : now;
        const rentalStartDate = Number.isNaN(parsedStart.getTime())
          ? now
          : parsedStart;
        const parsedEnd = rentalDetails?.endDate
          ? new Date(rentalDetails.endDate)
          : rentalStartDate;
        const rentalEndDate = Number.isNaN(parsedEnd.getTime())
          ? rentalStartDate
          : parsedEnd;
        const rentalAssetName =
          rentalDetails?.assetName?.trim() || ticket.title;
        const rentalVendorName =
          rentalDetails?.landlordName?.trim() ||
          ticket.recipientName?.trim() ||
          requester.name ||
          "Vendor Sewa";

        await EquipmentRental.findOneAndUpdate(
          { sourceTicketId: ticketId },
          {
            $set: {
              type: rentalType,
              usageScope,
              name: rentalAssetName,
              codeOrPlate:
                rentalType === "VEHICLE"
                  ? rentalDetails?.codeOrPlate?.trim() || null
                  : null,
              vendorName: rentalVendorName,
              vendorPhone: rentalDetails?.landlordPhone?.trim() || null,
              propertyAddress:
                rentalType === "HOUSE"
                  ? rentalDetails?.propertyAddress?.trim() || null
                  : null,
              landlordName:
                rentalType === "HOUSE"
                  ? rentalDetails?.landlordName?.trim() ||
                    ticket.recipientName?.trim() ||
                    null
                  : null,
              landlordPhone:
                rentalType === "HOUSE"
                  ? rentalDetails?.landlordPhone?.trim() || null
                  : null,
              occupantCount:
                rentalType === "HOUSE"
                  ? (rentalDetails?.occupantCount ?? null)
                  : null,
              rentalPeriodType: rentalDetails?.periodType || "MONTHLY",
              startDate: rentalStartDate,
              endDate: rentalEndDate,
              duration: rentalDuration,
              ratePerPeriod: ratePerPeriodScaled,
              additionalCost: BigInt(0),
              totalCost: totalCostScaled,
              status: "ACTIVE",
              withOperator: false,
              operatorName: null,
              withFuel: false,
              projectId: effectiveRentalProjectId,
              sourceTicketId: ticketId,
              cashflowId,
              paymentTransactionId: paymentId,
              paymentStatus: "PAID",
              paidAt: now,
              paidById: session.user.id,
              paidByName: session.user.name || null,
              proofOfPaymentUrl: receiptUrl,
              paymentBankName: ticket.bankName ?? null,
              paymentAccountNumber: ticket.accountNumber ?? null,
              paymentAccountName: ticket.recipientName ?? null,
              updatedAt: now,
            },
            $setOnInsert: {
              _id: randomUUID(),
              notes: ticket.description ?? null,
              createdById: ticket.requesterId,
              createdByName: requester.name || null,
              createdAt: now,
            },
          },
          { upsert: true, new: true, session: mongoSession },
        );
      }

      if (order && confirmationOrderNumber && confirmationPublicCode) {
        const subtotal =
          invoice?.subTotal ??
          order.items.reduce((sum, item) => sum + item.totalPrice, 0);
        const tax =
          invoice?.tax ??
          (order.includeTax ? Math.round(subtotal * 0.11 * 100) / 100 : 0);
        const confirmationId = randomUUID();
        await OrderConfirmation.create(
          [
            {
              _id: confirmationId,
              publicCode: confirmationPublicCode,
              koNumber: confirmationOrderNumber,
              poId: order.id,
              paymentTransactionId: paymentId,
              paymentTerms: order.paymentTerms,
              paymentType,
              paymentAmount: amount,
              transferDestination: transferDestination.trim(),
              proofOfTransferUrl: receiptUrl,
              paidAt: now,
              subTotal: subtotal,
              tax,
              grandTotal: invoice?.grandTotal ?? subtotal + tax,
              createdAt: now,
            },
          ],
          { session: mongoSession },
        );
        if (order.items.length) {
          await KOItem.insertMany(
            order.items.map((item) => ({
              _id: randomUUID(),
              koId: confirmationId,
              itemCode: item.itemCode,
              description: item.itemName,
              quantity: item.quantity,
              unit: item.unit,
              unitPrice: item.unitPrice,
              totalPrice: item.totalPrice,
            })),
            { session: mongoSession },
          );
        }
        if (invoice) {
          await Invoice.updateMany(
            { poId: order.id, status: { $ne: "PAID" } },
            { $set: { status: isFullyPaid ? "PAID" : "PARTIAL", updatedAt: now } },
            { session: mongoSession },
          );
        }
      }

      if (order) {
        await PurchaseOrder.updateOne(
          { _id: order.id },
          {
            $set: {
              paymentStatus: isFullyPaid ? "PAID" : "PARTIAL",
              updatedAt: now,
              ...(isFullyPaid
                ? {
                    paidAt: now,
                    paymentReceiptUrl: receiptUrl,
                    transferDestination: transferDestination.trim(),
                  }
                : {}),
            },
          },
          { session: mongoSession },
        );
        if (isFullyPaid) {
          await receivePurchaseOrderStockMongo(mongoSession, {
            purchaseOrderId: order.id,
            poNumber: order.poNumber,
            vendorName: order.vendorName,
            projectId: ticket.projectId,
            receivedById: session.user.id,
            notes: `Penerimaan pembelian PO ${order.poNumber}; menunggu DO untuk pemenuhan tiket.`,
            items: order.items,
          });
        }
      }

      const isShippingCostRequest =
        ticket.requestCategory === TicketRequestCategory.SHIPPING_COST;
      const [allTicketPos, ticketItemsAfterPayment] = await Promise.all([
        PurchaseOrder.find({
          ticketId,
          status: { $ne: "REJECTED" },
        })
          .select({ _id: 1, paidAt: 1, vendorInvoiceUrl: 1, status: 1 })
          .session(mongoSession)
          .lean(),
        TicketItem.find({ ticketId })
          .select({ status: 1, categoryHint: 1 })
          .session(mongoSession)
          .lean(),
      ]);
      const unpaidTicketPos = allTicketPos.filter((po) => !po.paidAt);
      const unpaidPoIds = unpaidTicketPos.map((po) => String(po._id));
      const unpaidInvoiceExists =
        unpaidPoIds.length > 0 &&
        Boolean(
          await Invoice.exists({
            poId: { $in: unpaidPoIds },
            status: { $ne: "PAID" },
          }).session(mongoSession),
        );
      const hasOtherUnpaidInvoicedPo =
        unpaidTicketPos.some((po) => Boolean(po.vendorInvoiceUrl)) ||
        unpaidInvoiceExists;
      const hasPendingNonContractItems = ticketItemsAfterPayment.some(
        (item) =>
          item.categoryHint !== TicketCategoryHint.CONTRACT &&
          item.status === "PENDING",
      );
      const advanceableStatuses: TicketStatus[] = [
        TicketStatus.APPROVED_DIR,
        TicketStatus.WAITING_FINANCE_PAYMENT,
        TicketStatus.PROCESSED_LOGISTIC,
        TicketStatus.PROCESSED_FINANCE,
      ];
      const shouldAdvanceTicketStatus =
        isFullyPaid &&
        advanceableStatuses.includes(ticket.status as TicketStatus);
      const completedByFinance =
        shouldAdvanceTicketStatus && !order && !isShippingCostRequest;
      const nextTicketStatus = shouldAdvanceTicketStatus
        ? completedByFinance
          ? TicketStatus.COMPLETED
          : hasOtherUnpaidInvoicedPo
            ? TicketStatus.WAITING_FINANCE_PAYMENT
            : hasPendingNonContractItems || unpaidTicketPos.length > 0
              ? TicketStatus.PROCESSED_LOGISTIC
              : TicketStatus.PROCESSED_FINANCE
        : null;
      const ticketPaymentStatus = order
        ? unpaidTicketPos.length === 0
          ? "PAID"
          : "PARTIAL"
        : isFullyPaid
          ? "PAID"
          : "PARTIAL";
      const ticketUpdate: Record<string, unknown> = {
        transferReceiptUrl: receiptUrl,
        transferDestination: effectiveTransferDestination,
        paymentStatus: ticketPaymentStatus,
        updatedAt: now,
        ...(isInternalFundingRequest ? { paymentProofUrl: receiptUrl } : {}),
        ...(establishedTicketNominal !== null
          ? {
              requestedAmount: Math.round(establishedTicketNominal),
              totalAmount: scaledIntegerFromDecimal(establishedTicketNominal),
            }
          : {}),
        ...(nextTicketStatus ? { status: nextTicketStatus } : {}),
      };
      await Ticket.updateOne(
        { _id: ticketId },
        { $set: ticketUpdate },
        { session: mongoSession },
      );

      if (ticket.type === TicketType.MATERIAL) {
        const items = await TicketItem.find({ ticketId })
          .select({ status: 1, doItemId: 1 })
          .session(mongoSession)
          .lean();
        if (items.length === 0 && isShippingCostRequest) {
          const deliveryOrders = await DeliveryOrder.find({ ticketId })
            .select({ status: 1 })
            .session(mongoSession)
            .lean();
          await Ticket.updateOne(
            { _id: ticketId },
            {
              $set: {
                fulfillmentStatus:
                  ticket.status === TicketStatus.COMPLETED
                    ? "COMPLETED"
                    : deliveryOrders.length
                      ? "PARTIALLY_FULFILLED"
                      : "PENDING",
              },
            },
            { session: mongoSession },
          );
        } else {
          const allProcessed = items.length > 0 &&
            items.every((item) => item.status === "PROCESSED_TO_DO");
          const hasAnyFulfillment = items.some(
            (item) => item.status !== "PENDING",
          );
          await Ticket.updateOne(
            { _id: ticketId },
            {
              $set: {
                fulfillmentStatus: allProcessed
                  ? "COMPLETED"
                  : hasAnyFulfillment
                    ? "PARTIALLY_FULFILLED"
                    : "PENDING",
              },
            },
            { session: mongoSession },
          );
        }
      }
      await TicketAuditLog.create(
        [
          {
            _id: randomUUID(),
            ticketId,
            userId: session.user.id,
            action: isFullyPaid
              ? "FINANCE_PAYMENT_COMPLETED"
              : "FINANCE_PAYMENT_PARTIAL",
            notes: isShippingCostRequest && isFullyPaid
              ? `Pelunasan biaya pengiriman sebesar Rp${amount.toLocaleString("id-ID")} berhasil dibayar; diteruskan ke Logistik untuk menerbitkan Surat Jalan (DO).`
              : `${paymentType === PaymentType.DOWN_PAYMENT ? "DP" : paymentType === PaymentType.PROGRESS_PAYMENT ? "Pembayaran termin" : "Pelunasan"} sebesar Rp${amount.toLocaleString("id-ID")}; sisa tagihan Rp${newRemaining.toLocaleString("id-ID")}.`,
            createdAt: now,
          },
        ],
        { session: mongoSession },
      );

      const logisticsUsers = await User.find({
        isActive: true,
        role: { $in: LOGISTICS_DB_ROLES },
      })
        .select({ _id: 1 })
        .session(mongoSession)
        .lean();
      const notificationRows: Array<Record<string, string | Date>> = [];
      const addRoleNotification = (
        users: typeof logisticsUsers,
        title: string,
        message: string,
        actionUrl: string,
      ) => {
        for (const user of users) {
          notificationRows.push({
            _id: randomUUID(),
            userId: String(user._id),
            title,
            message,
            type: NotificationType.SUCCESS,
            actionUrl,
            createdAt: now,
          });
        }
      };
      if (isShippingCostRequest && isFullyPaid) {
        addRoleNotification(
          logisticsUsers,
          "Biaya Pengiriman Dibayar - Siap Terbitkan DO",
          `${ticket.ticketNumber} · ${ticket.title} telah dibayar Keuangan. Silakan terbitkan Surat Jalan (DO) untuk pengiriman barang.`,
          `/apps/orders/new?type=do&ticketId=${encodeURIComponent(ticketId)}`,
        );
      }
      if (order && confirmationOrderNumber) {
        addRoleNotification(
          logisticsUsers,
          "KO Siap Dikirim ke Vendor",
          `KO ${confirmationOrderNumber} untuk pembayaran ${paymentType === PaymentType.DOWN_PAYMENT ? "DP" : paymentType === PaymentType.PROGRESS_PAYMENT ? "termin" : "pelunasan"} PO #${order.poNumber} siap diteruskan bersama bukti transfer.`,
          "/apps/logistics?tab=documents",
        );
      }
      if (order && isFullyPaid) {
        addRoleNotification(
          logisticsUsers,
          "PO Lunas",
          `PO #${order.poNumber} telah lunas dan material masuk stok gudang.`,
          `/apps/logistics?tab=tickets&openSheet=${encodeURIComponent(ticketId)}`,
        );
      }

      if (completedByFinance || ticket.requesterId !== session.user.id) {
        const requesterActive = await User.exists({
          _id: ticket.requesterId,
          isActive: true,
        }).session(mongoSession);
        if (requesterActive) {
          const title = completedByFinance
            ? "Tiket Selesai - Pembayaran Diproses"
            : isFullyPaid
              ? isShippingCostRequest
                ? "Biaya Pengiriman Dibayar"
                : order
                  ? "Pembayaran PO Tiket Lunas"
                  : "Pembayaran Tiket Lunas"
              : "Pembayaran Sebagian Tiket Dicatat";
          const message = completedByFinance
            ? `${ticket.ticketNumber} · ${ticket.title} telah dibayar Keuangan (Rp${amount.toLocaleString("id-ID")}) dengan bukti pembayaran terlampir.`
            : isFullyPaid
              ? `${ticket.ticketNumber} · ${ticket.title} telah dilunasi Keuangan (Rp${amount.toLocaleString("id-ID")}).`
              : `${ticket.ticketNumber} · ${paymentType === PaymentType.DOWN_PAYMENT ? "DP" : "Pembayaran termin"} Rp${amount.toLocaleString("id-ID")} telah diproses Keuangan (sisa Rp${newRemaining.toLocaleString("id-ID")}).`;
          notificationRows.push({
            _id: randomUUID(),
            userId: ticket.requesterId,
            title,
            message,
            type: isFullyPaid ? NotificationType.SUCCESS : NotificationType.INFO,
            actionUrl: `/apps/tickets?openSheet=${encodeURIComponent(ticketId)}`,
            createdAt: now,
          });
        }
      }
      if (notificationRows.length) {
        await Notification.insertMany(notificationRows, { session: mongoSession });
      }
    });
  } catch (error) {
    await removeFinancePaymentProofs(newlyUploadedProofUrls);
    console.error("Finance ticket payment failed:", error);
    return actionFailure(
      error instanceof Error
        ? error.message
        : "Pembayaran tiket gagal diproses. Silakan coba kembali.",
    );
  }

  revalidatePath("/apps/tickets");
  revalidatePath("/apps/logistics");
  revalidatePath("/apps/logistics/stock");
  revalidatePath("/apps/finance");
  revalidatePath("/apps/approvals");
  revalidatePath("/apps/projects");
  if (paidProjectId) {
    revalidatePath(`/apps/projects/${paidProjectId}`);
  }
  return {
    success: true,
    message:
      paymentType === PaymentType.FULL_PAYMENT
        ? "Pelunasan berhasil dicatat."
        : "Pembayaran sebagian berhasil dicatat; sisa tagihan tetap terbuka.",
  };
}

export async function processFinanceStandalonePurchaseOrderPayment(
  publicCode: string,
  proof: FinancePaymentProofInput,
  transferDestination: string,
  financeAccountId: string,
  paymentType: PaymentType = PaymentType.FULL_PAYMENT,
  requestedPaymentAmount?: number,
  proofDocType?: string,
): Promise<TicketActionResult> {
  const session = await auth();
  if (!session?.user?.id || !canOperateFinanceActions(session.user.role)) {
    return actionFailure("Hanya Keuangan atau Wakil Direktur yang dapat menyelesaikan pembayaran PO.");
  }
  if (!isValidPublicCode(publicCode)) {
    return actionFailure("Kode Purchase Order tidak valid.");
  }
  if (
    !isBoundedText(transferDestination, 300) ||
    !isBoundedText(financeAccountId, 100)
  ) {
    return actionFailure(
      "Keterangan tujuan transfer dan buku bank/kas sumber wajib dipilih.",
    );
  }
  if (!isValidFinancePaymentProofInput(proof)) {
    return actionFailure("Bukti pembayaran wajib diunggah.");
  }
  if (!Object.values(PaymentType).includes(paymentType)) {
    return actionFailure("Jenis pembayaran tidak valid.");
  }
  if (
    paymentType !== PaymentType.FULL_PAYMENT &&
    (!Number.isFinite(requestedPaymentAmount) ||
      requestedPaymentAmount! <= 0)
  ) {
    return actionFailure("Nominal pembayaran sebagian harus lebih besar dari nol.");
  }

  let receiptUrls: string[] = [];
  let newlyUploadedProofUrls: string[] = [];
  let receiptUrl: string;
  try {
    await connectToMongoDB();
    const orderBeforeUpload = await PurchaseOrder.findOne({ publicCode })
      .select({ _id: 1, projectId: 1, paymentMethod: 1 })
      .lean();
    const storedProofs = await storeFinancePaymentProofs(proof, {
      projectId:
        typeof orderBeforeUpload?.projectId === "string" &&
        orderBeforeUpload.projectId.trim()
          ? orderBeforeUpload.projectId.trim()
          : null,
      kind: normalizeFinanceAssetKind(
        proofDocType,
        orderBeforeUpload?.paymentMethod === POPaymentMethod.CASH ? "KWT" : "BKT",
      ),
      entityType: "PurchaseOrder",
      entityId: orderBeforeUpload?._id
        ? String(orderBeforeUpload._id)
        : undefined,
      uploadedById: session.user.id,
    });
    receiptUrls = storedProofs.urls;
    newlyUploadedProofUrls = storedProofs.newlyUploadedUrls;
    receiptUrl = receiptUrls[0];
  } catch (error) {
    return actionFailure(
      error instanceof Error ? error.message : "File bukti gagal diproses.",
    );
  }

  try {
    const mongoose = await connectToMongoDB();
    await mongoose.connection.transaction(async (mongoSession) => {
      const order = await PurchaseOrder.findOne({ publicCode })
        .session(mongoSession)
        .lean();
      if (!order || order.ticketId) {
        throw new Error("PO restock gudang tidak ditemukan.");
      }
      if (order.status !== POStatus.APPROVED) {
        throw new Error("PO belum disetujui Direktur.");
      }
      const invoice = await Invoice.findOne({ poId: String(order._id) })
        .sort({ createdAt: -1 })
        .session(mongoSession)
        .lean();
      if (!order.vendorInvoiceUrl && !invoice?.documentUrl) {
        throw new Error("Logistik harus mengunggah invoice/bon sebelum pembayaran PO.");
      }
      const items = await POItem.find({ poId: String(order._id) })
        .sort({ _id: 1 })
        .session(mongoSession)
        .lean();
      const now = new Date();
      const lockUpdate = await PurchaseOrder.updateOne(
        { _id: order._id },
        { $set: { updatedAt: now } },
        { session: mongoSession },
      );
      if (lockUpdate.matchedCount !== 1) {
        throw new Error("PO restock gudang tidak ditemukan.");
      }

      const subtotal =
        invoice?.subTotal ??
        items.reduce((sum, item) => sum + item.totalPrice, 0);
      const tax =
        invoice?.tax ??
        Math.round(subtotal * (order.includeTax ? 0.11 : 0) * 100) / 100;
      const total = invoice?.grandTotal ?? subtotal + tax;
      const paymentHistory = await PaymentTransaction.find({
        poId: String(order._id),
        status: PaymentStatus.PAID,
      })
        .session(mongoSession)
        .select({ amount: 1 })
        .lean();
      const paidAmount = paymentHistory.reduce(
        (sum, payment) => sum + payment.amount,
        0,
      );
      if (
        paymentType === PaymentType.DOWN_PAYMENT &&
        paymentHistory.length > 0
      ) {
        throw new Error("DP hanya dapat digunakan pada pembayaran pertama.");
      }
      const { amount, isFullyPaid } = allocatePaymentAmount(
        total,
        paidAmount,
        paymentType,
        requestedPaymentAmount,
      );
      const year = now.getFullYear();
      let confirmationOrderNumber = "";
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const sequence = await DocumentNumberSequence.findOneAndUpdate(
          { kind: "KO", year },
          {
            $inc: { value: 1 },
            $setOnInsert: { _id: randomUUID() },
          },
          { upsert: true, new: true, session: mongoSession },
        );
        if (!sequence) throw new Error("Nomor KO gagal dibuat.");
        const candidate = `SPE-${new Intl.NumberFormat("id-ID", {
          maximumFractionDigits: 0,
        }).format(sequence.value)}/KO/${year}`;
        const [existingPayment, existingConfirmation] = await Promise.all([
          PaymentTransaction.exists({
            confirmationOrderNumber: candidate,
          }).session(mongoSession),
          OrderConfirmation.exists({ koNumber: candidate }).session(mongoSession),
        ]);
        if (!existingPayment && !existingConfirmation) {
          confirmationOrderNumber = candidate;
          break;
        }
      }
      if (!confirmationOrderNumber) {
        throw new Error("Nomor KO unik tidak dapat dibuat.");
      }
      let confirmationPublicCode = "";
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const candidate = generateRandomCode();
        if (!(await OrderConfirmation.exists({ publicCode: candidate }).session(mongoSession))) {
          confirmationPublicCode = candidate;
          break;
        }
      }
      if (!confirmationPublicCode) {
        throw new Error("Kode KO unik tidak dapat dibuat.");
      }

      const paymentId = randomUUID();
      await PaymentTransaction.create(
        [
          {
            _id: paymentId,
            poId: String(order._id),
            confirmationOrderNumber,
            paymentType,
            amount,
            transferDestination: transferDestination.trim(),
            status: PaymentStatus.PAID,
            processedById: session.user.id,
            proofOfTransferUrl: receiptUrl,
            additionalProofUrls: receiptUrls.slice(1),
            proofEditDisabledUrls: receiptUrls,
            paidAt: now,
            createdAt: now,
          },
        ],
        { session: mongoSession },
      );
      const account = await FinanceAccount.findOneAndUpdate(
        { _id: financeAccountId, balance: { $gte: amount } },
        { $inc: { balance: -amount } },
        { new: true, session: mongoSession },
      ).select({ _id: 1 });
      if (!account) {
        const accountExists = await FinanceAccount.exists({
          _id: financeAccountId,
        }).session(mongoSession);
        throw new Error(
          accountExists
            ? "Saldo buku bank/kas tidak mencukupi."
            : "Buku bank/kas sumber pembayaran tidak ditemukan.",
        );
      }
      await Cashflow.create(
        [
          {
            _id: randomUUID(),
            type: "OUT",
            amount,
            sourceDesc: `Pembayaran ${order.poNumber} · ${order.vendorName}`,
            projectId: order.projectId ?? null,
            paymentMethod: "TRANSFER",
            proofUrl: receiptUrl,
            accountId: financeAccountId,
            recordedBy: session.user.id,
            paymentTransactionId: paymentId,
            createdAt: now,
          },
        ],
        { session: mongoSession },
      );
      await OrderConfirmation.create(
        [
          {
            _id: randomUUID(),
            publicCode: confirmationPublicCode,
            koNumber: confirmationOrderNumber,
            poId: String(order._id),
            paymentTransactionId: paymentId,
            paymentTerms: order.paymentTerms,
            paymentType,
            paymentAmount: amount,
            transferDestination: transferDestination.trim(),
            proofOfTransferUrl: receiptUrl,
            paidAt: now,
            subTotal: subtotal,
            tax,
            grandTotal: invoice?.grandTotal ?? total,
            createdAt: now,
          },
        ],
        { session: mongoSession },
      );
      const confirmation = await OrderConfirmation.findOne({
        paymentTransactionId: paymentId,
      })
        .select({ _id: 1 })
        .session(mongoSession)
        .lean();
      if (!confirmation) throw new Error("KO tidak berhasil disimpan.");
      if (items.length) {
        await KOItem.insertMany(
          items.map((item) => ({
            _id: randomUUID(),
            koId: String(confirmation._id),
            itemCode: item.itemCode,
            description: item.itemName,
            quantity: item.quantity,
            unit: item.unit,
            unitPrice: item.unitPrice,
            totalPrice: item.totalPrice,
          })),
          { session: mongoSession },
        );
      }
      if (invoice) {
        await Invoice.updateMany(
          { poId: String(order._id), status: { $ne: "PAID" } },
          { $set: { status: isFullyPaid ? "PAID" : "PARTIAL", updatedAt: now } },
          { session: mongoSession },
        );
      }
      if (isFullyPaid) {
        await PurchaseOrder.updateOne(
          { _id: order._id },
          {
            $set: {
              paidAt: now,
              paymentReceiptUrl: receiptUrl,
              transferDestination: transferDestination.trim(),
              updatedAt: now,
            },
          },
          { session: mongoSession },
        );
      }

      const logisticsUsers = await User.find({
        isActive: true,
        role: { $in: LOGISTICS_DB_ROLES },
      })
        .select({ _id: 1 })
        .session(mongoSession)
        .lean();
      if (logisticsUsers.length) {
        const messages = [
          {
            _id: randomUUID(),
            userId: "",
            title: "KO Siap Dikirim ke Vendor",
            message: `KO ${confirmationOrderNumber} untuk pembayaran ${paymentType === PaymentType.DOWN_PAYMENT ? "DP" : paymentType === PaymentType.PROGRESS_PAYMENT ? "termin" : "pelunasan"} PO #${order.poNumber} siap diteruskan bersama bukti transfer.`,
            type: NotificationType.SUCCESS,
            actionUrl: "/apps/logistics?tab=documents",
            createdAt: now,
          },
          ...(isFullyPaid
            ? [
                {
                  _id: randomUUID(),
                  userId: "",
                  title: "PO Lunas, Menunggu Penerimaan",
                  message: `Pembayaran PO #${order.poNumber} telah lunas. Catat penerimaan barang setelah dikirim vendor.`,
                  type: NotificationType.SUCCESS,
                  actionUrl: "/apps/logistics?tab=documents",
                  createdAt: now,
                },
              ]
            : []),
        ];
        await Notification.insertMany(
          messages.flatMap((message) =>
            logisticsUsers.map((user) => ({
              ...message,
              _id: randomUUID(),
              userId: String(user._id),
            })),
          ),
          { session: mongoSession },
        );
      }
    });
  } catch (error) {
    await removeFinancePaymentProofs(newlyUploadedProofUrls);
    console.error("Standalone Purchase Order payment failed:", error);
    return actionFailure(
      error instanceof Error &&
        (error.message === "PO restock gudang tidak ditemukan." ||
          error.message === "PO belum disetujui Direktur." ||
          error.message === "PO ini sudah lunas." ||
          error.message.startsWith("Total tagihan") ||
          error.message.startsWith("Tagihan sudah lunas.") ||
          error.message.startsWith("Nominal") ||
          error.message.startsWith("Saldo buku bank/kas") ||
          error.message.startsWith("Buku bank/kas sumber") ||
          error.message.startsWith("Barang ") ||
          error.message.startsWith("PO tidak memiliki rincian") ||
          error.message.startsWith("Status pembayaran PO") ||
          error.message.startsWith("DP hanya"))
        ? error.message
        : "Pembayaran PO gagal diproses. Muat ulang halaman dan coba kembali.",
    );
  }

  revalidatePath("/apps/finance");
  revalidatePath("/apps/logistics");
  revalidatePath("/apps/logistics/stock");
  revalidatePath("/apps/orders");
  revalidatePath(`/d/${publicCode}`);
  return {
    success: true,
    message:
      paymentType === PaymentType.FULL_PAYMENT
        ? "Pelunasan PO berhasil; menunggu pengiriman vendor dan konfirmasi penerimaan Logistik."
        : "Pembayaran sebagian PO berhasil dicatat; PO menunggu pelunasan.",
  };
}

export async function processFinanceDirectStockPurchasePayment(
  purchaseId: string,
  proof: FinancePaymentProofInput,
  transferDestination: string,
  financeAccountId: string,
  paymentType: PaymentType = PaymentType.FULL_PAYMENT,
  requestedPaymentAmount?: number,
  requestedPaymentMethod?: POPaymentMethod,
  proofDocType?: string,
): Promise<TicketActionResult> {
  const session = await auth();
  if (!session?.user?.id || !canOperateFinanceActions(session.user.role)) {
    return actionFailure(
      "Hanya Keuangan atau Wakil Direktur yang dapat memproses pembayaran pembelian langsung.",
    );
  }
  if (typeof purchaseId !== "string" || !purchaseId.trim()) {
    return actionFailure("Data pembelian tidak valid.");
  }
  if (
    typeof transferDestination !== "string" ||
    transferDestination.trim().length > 300 ||
    !isBoundedText(financeAccountId, 100) ||
    (requestedPaymentMethod !== undefined &&
      !Object.values(POPaymentMethod).includes(requestedPaymentMethod))
  ) {
    return actionFailure(
      "Keterangan tujuan transfer dan buku bank/kas sumber wajib dipilih.",
    );
  }
  if (
    !isValidFinancePaymentProofInput(proof) ||
    !Object.values(PaymentType).includes(paymentType)
  ) {
    return actionFailure("Jenis pembayaran atau bukti transfer tidak valid.");
  }
  if (
    paymentType !== PaymentType.FULL_PAYMENT &&
    (!Number.isFinite(requestedPaymentAmount) || requestedPaymentAmount! <= 0)
  ) {
    return actionFailure("Nominal pembayaran sebagian harus lebih besar dari nol.");
  }

  let receiptUrls: string[] = [];
  let newlyUploadedProofUrls: string[] = [];
  let receiptUrl: string;
  try {
    await connectToMongoDB();
    const dspBeforeUpload = await DirectStockPurchase.findById(purchaseId)
      .select({ _id: 1, ticketId: 1, paymentMethod: 1 })
      .lean();
    let dspProjectId: string | null = null;
    if (dspBeforeUpload?.ticketId) {
      const dspTicket = await Ticket.findById(dspBeforeUpload.ticketId)
        .select({ projectId: 1 })
        .lean();
      dspProjectId =
        typeof dspTicket?.projectId === "string" && dspTicket.projectId.trim()
          ? dspTicket.projectId.trim()
          : null;
    }
    const effectiveMethod =
      requestedPaymentMethod ?? dspBeforeUpload?.paymentMethod;
    const storedProofs = await storeFinancePaymentProofs(proof, {
      projectId: dspProjectId,
      kind: normalizeFinanceAssetKind(
        proofDocType,
        effectiveMethod === POPaymentMethod.CASH ? "KWT" : "BKT",
      ),
      entityType: "DirectStockPurchase",
      entityId: purchaseId,
      ticketId: dspBeforeUpload?.ticketId ?? null,
      uploadedById: session.user.id,
    });
    receiptUrls = storedProofs.urls;
    newlyUploadedProofUrls = storedProofs.newlyUploadedUrls;
    receiptUrl = receiptUrls[0];
  } catch (error) {
    return actionFailure(
      error instanceof Error ? error.message : "File bukti gagal diproses.",
    );
  }

  let paidDirectProjectId: string | null = null;
  try {
    const mongoose = await connectToMongoDB();
    await mongoose.connection.transaction(async (mongoSession) => {
      const purchase = await DirectStockPurchase.findById(purchaseId)
        .session(mongoSession)
        .lean();
      if (!purchase) throw new Error("Pembelian langsung tidak ditemukan.");
      if (!purchase.isApprovedByDirector) {
        throw new Error("Pembelian langsung wajib disetujui Direktur sebelum pembayaran.");
      }
      if (!purchase.vendorInvoiceUrl) {
        throw new Error("Logistik harus melampirkan invoice/bon sebelum pembayaran.");
      }
      const resolvedPaymentMethod =
        requestedPaymentMethod ??
        purchase.paymentMethod ??
        POPaymentMethod.TRANSFER;
      const resolvedTransferDestination =
        transferDestination.trim() ||
        (resolvedPaymentMethod === POPaymentMethod.CASH
          ? "Pembayaran tunai pembelian langsung"
          : "");
      if (!resolvedTransferDestination) {
        throw new Error(
          "Keterangan tujuan transfer wajib diisi untuk pembayaran transfer.",
        );
      }

      const now = new Date();
      const lockUpdate = await DirectStockPurchase.updateOne(
        { _id: purchaseId },
        { $set: { updatedAt: now } },
        { session: mongoSession },
      );
      if (lockUpdate.matchedCount !== 1) {
        throw new Error("Pembelian langsung tidak ditemukan.");
      }
      const paymentHistory = await PaymentTransaction.find({
        directStockPurchaseId: purchaseId,
        status: PaymentStatus.PAID,
      })
        .session(mongoSession)
        .select({ amount: 1 })
        .lean();
      const paidAmount = paymentHistory.reduce(
        (sum, payment) => sum + payment.amount,
        0,
      );
      if (
        paymentType === PaymentType.DOWN_PAYMENT &&
        paymentHistory.length > 0
      ) {
        throw new Error("DP hanya dapat digunakan pada pembayaran pertama.");
      }
      const total = decimalFromScaledInteger(purchase.totalAmount).toNumber();
      const { amount, isFullyPaid } = allocatePaymentAmount(
        total,
        paidAmount,
        paymentType,
        requestedPaymentAmount,
      );
      const ticket = purchase.ticketId
        ? await Ticket.findById(purchase.ticketId)
            .select({ projectId: 1 })
            .session(mongoSession)
            .lean()
        : null;
      paidDirectProjectId =
        typeof ticket?.projectId === "string" && ticket.projectId.trim()
          ? ticket.projectId.trim()
          : null;
      const account = await FinanceAccount.findOneAndUpdate(
        { _id: financeAccountId, balance: { $gte: amount } },
        { $inc: { balance: -amount } },
        { new: true, session: mongoSession },
      ).select({ _id: 1 });
      if (!account) {
        const accountExists = await FinanceAccount.exists({
          _id: financeAccountId,
        }).session(mongoSession);
        throw new Error(
          accountExists
            ? "Saldo buku bank/kas tidak mencukupi."
            : "Buku bank/kas sumber pembayaran tidak ditemukan.",
        );
      }

      const paymentId = randomUUID();
      await PaymentTransaction.create(
        [
          {
            _id: paymentId,
            directStockPurchaseId: purchaseId,
            paymentType,
            amount,
            transferDestination: resolvedTransferDestination,
            status: PaymentStatus.PAID,
            processedById: session.user.id,
            proofOfTransferUrl: receiptUrl,
            additionalProofUrls: receiptUrls.slice(1),
            proofEditDisabledUrls: receiptUrls,
            paidAt: now,
            createdAt: now,
          },
        ],
        { session: mongoSession },
      );
      await Cashflow.create(
        [
          {
            _id: randomUUID(),
            type: "OUT",
            amount,
            sourceDesc: `Pembelian langsung ${purchase.purchaseNumber} · ${purchase.vendorName}`,
            projectId: ticket?.projectId ?? null,
            paymentMethod:
              resolvedPaymentMethod === POPaymentMethod.CASH ? "CASH" : "TRANSFER",
            proofUrl: receiptUrl,
            accountId: financeAccountId,
            recordedBy: session.user.id,
            paymentTransactionId: paymentId,
            createdAt: now,
          },
        ],
        { session: mongoSession },
      );

      if (purchase.ticketId) {
        const paymentLabel =
          paymentType === PaymentType.DOWN_PAYMENT
            ? "DP"
            : paymentType === PaymentType.PROGRESS_PAYMENT
              ? "pembayaran termin"
              : isFullyPaid
                ? "pelunasan"
                : "pembayaran";
        await TicketAuditLog.create(
          [
            {
              _id: randomUUID(),
              ticketId: purchase.ticketId,
              userId: session.user.id,
              action: "DIRECT_PURCHASE_PAYMENT",
              notes: `${paymentLabel} pembelian langsung ${purchase.purchaseNumber} sebesar Rp${amount.toLocaleString("id-ID")} dicatat oleh Keuangan; bukti transfer tersedia di Riwayat Pembayaran.`,
              createdAt: now,
            },
          ],
          { session: mongoSession },
        );
      }
      if (isFullyPaid || resolvedPaymentMethod !== purchase.paymentMethod) {
        await DirectStockPurchase.updateOne(
          { _id: purchaseId },
          {
            $set: {
              ...(isFullyPaid ? { paidAt: now } : {}),
              ...(resolvedPaymentMethod !== purchase.paymentMethod
                ? { paymentMethod: resolvedPaymentMethod }
                : {}),
              updatedAt: now,
            },
          },
          { session: mongoSession },
        );
      }

      const notificationTitle =
        purchase.status === DirectStockPurchaseStatus.PENDING_RECEIPT &&
        paidAmount === 0
          ? "Pembelian Langsung Siap Diterima"
          : isFullyPaid && paidAmount > 0
            ? "Pembelian Langsung Lunas"
            : null;
      if (notificationTitle) {
        const recipients = await User.find({
          isActive: true,
          role: { $in: LOGISTICS_DB_ROLES },
        })
          .select({ _id: 1 })
          .session(mongoSession)
          .lean();
        if (recipients.length) {
          await Notification.insertMany(
            recipients.map((recipient) => ({
              _id: randomUUID(),
              userId: String(recipient._id),
              title: notificationTitle,
              message:
                notificationTitle === "Pembelian Langsung Siap Diterima"
                  ? `Bukti pembayaran pembelian ${purchase.purchaseNumber} telah diunggah. Logistik dapat mencatat penerimaan dan mengunggah foto barang.`
                  : `Pelunasan pembelian langsung ${purchase.purchaseNumber} (Rp${amount.toLocaleString("id-ID")}) telah dicatat Keuangan.`,
              type: NotificationType.SUCCESS,
              actionUrl: "/apps/logistics?tab=stock",
              createdAt: now,
            })),
            { session: mongoSession },
          );
        }
      }
    });
  } catch (error) {
    await removeFinancePaymentProofs(newlyUploadedProofUrls);
    console.error("Direct stock purchase payment failed:", error);
    return actionFailure(
      error instanceof Error &&
        (error.message === "Pembelian langsung tidak ditemukan." ||
          error.message ===
            "Pembelian langsung wajib disetujui Direktur sebelum pembayaran." ||
          error.message ===
            "Logistik harus melampirkan invoice/bon sebelum pembayaran." ||
          error.message ===
            "Keterangan tujuan transfer wajib diisi untuk pembayaran transfer." ||
        error.message === "Pembelian langsung ini sudah lunas." ||
          error.message.startsWith("Saldo buku bank/kas") ||
          error.message.startsWith("Buku bank/kas sumber") ||
          error.message.startsWith("Total tagihan") ||
          error.message.startsWith("Tagihan sudah lunas.") ||
          error.message.startsWith("DP hanya") ||
          error.message.startsWith("Nominal pembayaran"))
        ? error.message
        : "Pembayaran pembelian langsung gagal diproses. Coba kembali.",
    );
  }

  revalidatePath("/apps/finance");
  revalidatePath("/apps/logistics");
  revalidatePath("/apps/logistics/stock");
  revalidatePath("/apps/tickets");
  revalidatePath("/apps/projects");
  if (paidDirectProjectId) {
    revalidatePath(`/apps/projects/${paidDirectProjectId}`);
  }
  return {
    success: true,
    message:
      paymentType === PaymentType.FULL_PAYMENT
        ? "Pelunasan pembelian langsung berhasil dicatat."
        : "Pembayaran sebagian pembelian langsung berhasil dicatat.",
  };
}

export type PaymentRecordTarget =
  | { kind: "ticket"; id: string; poId?: string }
  | { kind: "purchase-order"; id: string }
  | { kind: "direct-purchase"; id: string };

export async function submitPaymentRecord(input: {
  target: PaymentRecordTarget;
  files?: File[];
  file?: File;
  proofOfTransferUrl?: string;
  transferDestination: string;
  financeAccountId: string;
  paymentType: PaymentType;
  amount?: number;
  paymentMethod?: POPaymentMethod;
  poId?: string;
  proofDocType?: FinanceDocKind | string;
}): Promise<TicketActionResult> {
  if (
    !input ||
    !input.target ||
    typeof input.target !== "object" ||
    typeof input.target.id !== "string" ||
    !input.target.id.trim()
  ) {
    return actionFailure("Data pembayaran atau bukti transfer tidak valid.");
  }
  const proofSourceCount = [
    input.files !== undefined,
    input.file !== undefined,
    input.proofOfTransferUrl !== undefined,
  ].filter(Boolean).length;
  if (
    proofSourceCount !== 1 ||
    (input.files !== undefined &&
      (!Array.isArray(input.files) ||
        !isValidFinancePaymentProofInput(input.files))) ||
    (input.file !== undefined &&
      (!(input.file instanceof File) ||
        !isValidFinancePaymentProofInput(input.file))) ||
    (input.proofOfTransferUrl !== undefined &&
      !isValidFinancePaymentProofInput(input.proofOfTransferUrl)) ||
    typeof input.transferDestination !== "string" ||
    input.transferDestination.length > 300 ||
    (input.paymentMethod !== POPaymentMethod.CASH &&
      !isBoundedText(input.transferDestination, 300)) ||
    !isBoundedText(input.financeAccountId, 100) ||
    !Object.values(PaymentType).includes(input.paymentType) ||
    (input.paymentMethod !== undefined &&
      !Object.values(POPaymentMethod).includes(input.paymentMethod))
  ) {
    return actionFailure("Data pembayaran atau bukti transfer tidak valid.");
  }
  const proof = input.files ?? input.proofOfTransferUrl ?? input.file;
  if (!proof) {
    return actionFailure("Bukti pembayaran wajib diunggah.");
  }
  if (input.target.kind === "ticket") {
    return processFinancePayment(
      input.target.id,
      proof,
      input.transferDestination,
      input.financeAccountId,
      input.paymentType,
      input.amount,
      input.paymentMethod,
      input.poId ?? input.target.poId,
      input.proofDocType,
    );
  }
  if (input.target.kind === "purchase-order") {
    return processFinanceStandalonePurchaseOrderPayment(
      input.target.id,
      proof,
      input.transferDestination,
      input.financeAccountId,
      input.paymentType,
      input.amount,
      input.proofDocType,
    );
  }
  if (input.target.kind === "direct-purchase") {
    return processFinanceDirectStockPurchasePayment(
      input.target.id,
      proof,
      input.transferDestination,
      input.financeAccountId,
      input.paymentType,
      input.amount,
      input.paymentMethod,
      input.proofDocType,
    );
  }
  return actionFailure("Jenis tagihan tidak valid.");
}

export async function replaceFinancePaymentProof(
  paymentTransactionId: string,
  existingProofUrl: string,
  proofIndex: number,
  file: File,
  proofDocType?: string,
): Promise<TicketActionResult> {
  const session = await auth();
  if (!session?.user?.id || !canOperateFinanceActions(session.user.role)) {
    return actionFailure("Hanya Keuangan atau Wakil Direktur yang dapat mengganti bukti transfer.");
  }
  const normalizedFile =
    file instanceof File ? normalizeFinancePaymentProofFile(file) : null;
  const isReplaceableExistingProofUrl =
    typeof existingProofUrl === "string" &&
    existingProofUrl.length > 0 &&
    existingProofUrl.length <= 2048 &&
    (isFinancePaymentProofUrl(existingProofUrl) ||
      isFinanceCashflowProofUrl(existingProofUrl) ||
      isCloudinaryPhotoUrl(existingProofUrl) ||
      /^\/api\/tickets\/receipts\/[A-Za-z0-9_.-]+$/i.test(existingProofUrl));
  if (
    !isBoundedText(paymentTransactionId, 191) ||
    !paymentTransactionId.trim() ||
    !isReplaceableExistingProofUrl ||
    !Number.isInteger(proofIndex) ||
    proofIndex < 0 ||
    proofIndex > 4 ||
    !normalizedFile ||
    normalizedFile.size < 1 ||
    normalizedFile.size > 5 * 1024 * 1024
  ) {
    return actionFailure("Pilih file bukti (PDF/JPG/PNG/WEBP) maksimal 5 MB.");
  }
  const isReplacingPhoto = /\.(?:jpe?g|png|webp)(?:[?#]|$)/i.test(
    existingProofUrl,
  );
  const isPhotoFile = ["image/jpeg", "image/png", "image/webp"].includes(
    normalizedFile.type,
  );
  if (
    (isReplacingPhoto && !isPhotoFile) ||
    (!isReplacingPhoto &&
      !isPhotoFile &&
      normalizedFile.type !== "application/pdf")
  ) {
    return actionFailure(
      isReplacingPhoto
        ? "Foto pengganti harus berformat JPG, PNG, atau WEBP."
        : "File pengganti harus PDF, JPG, PNG, atau WEBP.",
    );
  }

  let uploadedProofUrl: string | null = null;
  let storedProofUrl = "";
  try {
    const mongoose = await connectToMongoDB();
    const paymentBeforeUpload = await PaymentTransaction.findOne({
      _id: paymentTransactionId.trim(),
      status: PaymentStatus.PAID,
    })
      .select({
        ticketId: 1,
        poId: 1,
        directStockPurchaseId: 1,
        paymentMethod: 1,
      })
      .lean();
    let resolvedProjectId: string | null = null;
    const resolvedTicketId = paymentBeforeUpload?.ticketId?.trim() || null;
    if (resolvedTicketId) {
      const linkedTicket = await Ticket.findById(resolvedTicketId)
        .select({ projectId: 1 })
        .lean();
      resolvedProjectId = linkedTicket?.projectId?.trim() || null;
    }
    if (!resolvedProjectId && paymentBeforeUpload?.poId) {
      const linkedPo = await PurchaseOrder.findById(paymentBeforeUpload.poId)
        .select({ projectId: 1, ticketId: 1 })
        .lean();
      resolvedProjectId = linkedPo?.projectId?.trim() || null;
      if (!resolvedProjectId && linkedPo?.ticketId) {
        const poTicket = await Ticket.findById(linkedPo.ticketId)
          .select({ projectId: 1 })
          .lean();
        resolvedProjectId = poTicket?.projectId?.trim() || null;
      }
    }
    if (!resolvedProjectId && paymentBeforeUpload?.directStockPurchaseId) {
      const linkedDsp = await DirectStockPurchase.findById(
        paymentBeforeUpload.directStockPurchaseId,
      )
        .select({ ticketId: 1 })
        .lean();
      if (linkedDsp?.ticketId) {
        const dspTicket = await Ticket.findById(linkedDsp.ticketId)
          .select({ projectId: 1 })
          .lean();
        resolvedProjectId = dspTicket?.projectId?.trim() || null;
      }
    }

    const stored = await storeFinancePaymentProof(normalizedFile, {
      projectId: resolvedProjectId,
      kind: normalizeFinanceAssetKind(
        proofDocType,
        paymentBeforeUpload?.paymentMethod === POPaymentMethod.CASH
          ? "KWT"
          : "BKT",
      ),
      entityType: "PaymentTransaction",
      entityId: paymentTransactionId.trim(),
      ticketId: resolvedTicketId,
      uploadedById: session.user.id,
    });
    storedProofUrl = stored.url;
    uploadedProofUrl = stored.newlyUploaded ? storedProofUrl : null;
    if (!isFinancePaymentProofUrl(storedProofUrl)) {
      throw new Error("Cloudinary mengembalikan URL bukti yang tidak valid.");
    }

    const updated = await mongoose.connection.transaction(async (mongoSession) => {
      const currentPayment = await PaymentTransaction.findOne({
        _id: paymentTransactionId.trim(),
        status: PaymentStatus.PAID,
      })
        .session(mongoSession)
        .lean();
      if (!currentPayment) return false;

      if (
        (proofIndex === 0
          ? currentPayment.proofOfTransferUrl !== existingProofUrl
          : currentPayment.additionalProofUrls[proofIndex - 1] !==
            existingProofUrl) ||
        currentPayment.proofEditDisabledUrls.includes(existingProofUrl)
      ) {
        return false;
      }

      const setFields: Record<string, string> =
        proofIndex === 0
          ? { proofOfTransferUrl: storedProofUrl }
          : { [`additionalProofUrls.${proofIndex - 1}`]: storedProofUrl };
      const paymentUpdate = await PaymentTransaction.updateOne(
        {
          _id: paymentTransactionId.trim(),
          status: PaymentStatus.PAID,
          proofEditDisabledUrls: { $ne: existingProofUrl },
          ...(proofIndex === 0
            ? { proofOfTransferUrl: existingProofUrl }
            : {
                [`additionalProofUrls.${proofIndex - 1}`]: existingProofUrl,
              }),
        },
        {
          $set: setFields,
          $addToSet: { proofEditDisabledUrls: storedProofUrl },
        },
        { session: mongoSession },
      );
      if (paymentUpdate.modifiedCount !== 1) return false;

      if (proofIndex === 0) {
        await Promise.all([
          Cashflow.updateMany(
            { paymentTransactionId: paymentTransactionId.trim() },
            { $set: { proofUrl: storedProofUrl } },
            { session: mongoSession },
          ),
          OrderConfirmation.updateMany(
            { paymentTransactionId: paymentTransactionId.trim() },
            { $set: { proofOfTransferUrl: storedProofUrl } },
            { session: mongoSession },
          ),
          EquipmentRental.updateMany(
            {
              paymentTransactionId: paymentTransactionId.trim(),
              proofOfPaymentUrl: existingProofUrl,
            },
            { $set: { proofOfPaymentUrl: storedProofUrl, updatedAt: new Date() } },
            { session: mongoSession },
          ),
        ]);
        if (currentPayment.ticketId) {
          await Promise.all([
            Ticket.updateOne(
              {
                _id: currentPayment.ticketId,
                transferReceiptUrl: existingProofUrl,
              },
              { $set: { transferReceiptUrl: storedProofUrl } },
              { session: mongoSession },
            ),
            Ticket.updateOne(
              {
                _id: currentPayment.ticketId,
                paymentProofUrl: existingProofUrl,
              },
              { $set: { paymentProofUrl: storedProofUrl } },
              { session: mongoSession },
            ),
          ]);
        }
        if (currentPayment.poId) {
          await PurchaseOrder.updateOne(
            { _id: currentPayment.poId, paymentReceiptUrl: existingProofUrl },
            { $set: { paymentReceiptUrl: storedProofUrl } },
            { session: mongoSession },
          );
        }
      }
      return true;
    });
    if (!updated) {
      if (uploadedProofUrl) {
        await removeFinancePaymentProofs([uploadedProofUrl]);
      }
      return actionFailure(
        "Transaksi tidak ditemukan atau bukti transfernya sudah diperbarui.",
      );
    }
    if (existingProofUrl !== storedProofUrl) {
      const stillReferenced = await isAssetUrlReferencedInDb(
        existingProofUrl,
      ).catch(() => true);
      if (!stillReferenced) {
        await removeFinancePaymentProofs([existingProofUrl]);
      }
    }
  } catch (error) {
    if (uploadedProofUrl) {
      await removeFinancePaymentProofs([uploadedProofUrl]);
    }
    console.error("Finance payment proof replacement failed:", error);
    if (
      error instanceof CloudinaryPhotoValidationError ||
      error instanceof CloudinaryPrivatePdfValidationError
    ) {
      return actionFailure(error.message);
    }
    return actionFailure("Bukti transfer gagal diperbarui. Silakan coba kembali.");
  }

  revalidatePath("/apps/finance");
  revalidatePath("/apps/tickets");
  revalidatePath("/apps/orders");
  return {
    success: true,
    message: "Bukti transfer berhasil diperbarui.",
  };
}

export async function processMoverDelivery(
  ticketId: string,
  file: File,
  options?: {
    deliveryOrderPublicCode?: string;
    kilometerStart?: number;
    kilometerEnd?: number;
    notes?: string;
    receiverName?: string;
  },
): Promise<TicketActionResult> {
  const session = await auth();
  if (!session?.user?.id || session.user.role !== UserRole.MOVER) {
    return actionFailure("Hanya Mover yang dapat melakukan aksi pengiriman.");
  }

  const normalizedTicketId = isBoundedText(ticketId, 64) ? ticketId.trim() : "";
  if (!normalizedTicketId) {
    return actionFailure("Tiket tidak valid.");
  }

  if (!(file instanceof File) || file.size <= 0) {
    return actionFailure("Bukti foto serah terima wajib diunggah.");
  }

  const requestedPublicCode = isBoundedText(options?.deliveryOrderPublicCode, 64)
    ? options?.deliveryOrderPublicCode.trim()
    : "";
  const normalizedNotes =
    typeof options?.notes === "string" && options.notes.trim().length > 0
      ? options.notes.trim().slice(0, 1000)
      : null;
  const normalizedReceiverName =
    typeof options?.receiverName === "string" && options.receiverName.trim().length > 0
      ? options.receiverName.trim().slice(0, 120)
      : null;

  let moverTicketProjectId: string | null = null;
  try {
    const ticketBeforeUpload = await prisma.ticket.findUnique({
      where: { id: normalizedTicketId },
      select: { projectId: true },
    });
    moverTicketProjectId = ticketBeforeUpload?.projectId ?? null;
  } catch {
    moverTicketProjectId = null;
  }

  let proofUrl = "";
  try {
    proofUrl = await saveTicketReceipt(file, {
      projectId: moverTicketProjectId,
      kind: "SJN",
      docType: "BUKTI_KIRIM_MOVER",
      entityType: "Ticket",
      entityId: normalizedTicketId,
      ticketId: normalizedTicketId,
      uploadedById: session.user.id,
    });
  } catch (error) {
    return actionFailure(
      error instanceof Error
        ? error.message
        : "Gagal mengunggah foto bukti pengiriman.",
    );
  }

  let updatedPublicCode: string | null = null;

  try {
    await connectToMongoDB();

    const mongoDoMetas = await DeliveryOrder.find({ ticketId: normalizedTicketId })
      .select({ _id: 1, publicCode: 1, moverAssigneeId: 1 })
      .lean<Array<{ _id?: unknown; publicCode?: string; moverAssigneeId?: string | null }>>();
    const mongoMoverByDoId = new Map<string, string>();
    const mongoMoverByPublicCode = new Map<string, string>();
    for (const meta of mongoDoMetas) {
      const moverId =
        typeof meta.moverAssigneeId === "string" ? meta.moverAssigneeId.trim() : "";
      if (!moverId) continue;
      if (meta._id != null) {
        mongoMoverByDoId.set(String(meta._id), moverId);
      }
      if (typeof meta.publicCode === "string" && meta.publicCode.trim()) {
        mongoMoverByPublicCode.set(meta.publicCode.trim(), moverId);
      }
    }

    const moverUser = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { id: true, name: true },
    });

    await prisma.$transaction(async (transaction) => {
      await lockTicketFulfillment(transaction, normalizedTicketId);

      const ticket = await transaction.ticket.findUnique({
        where: { id: normalizedTicketId },
        select: {
          id: true,
          ticketNumber: true,
          title: true,
          status: true,
          requesterId: true,
          moverAssigneeId: true,
          projectId: true,
          receiptUrls: true,
          deliveryReceiptUrl: true,
          items: {
            select: {
              id: true,
              status: true,
              doItemId: true,
              categoryHint: true,
            },
          },
          deliveryOrders: {
            orderBy: { createdAt: "asc" },
            select: {
              id: true,
              publicCode: true,
              doNumber: true,
              status: true,
              deliveryMethod: true,
              vehicleId: true,
              departureKilometer: true,
              driverName: true,
              createdById: true,
              arrivalPhotoUrl: true,
            },
          },
        },
      });

      if (!ticket) {
        throw new Error("Tiket tidak ditemukan.");
      }

      if (
        ticket.status === TicketStatus.DRAFT ||
        ticket.status === TicketStatus.PENDING_DIRECTOR ||
        ticket.status === TicketStatus.REJECTED ||
        ticket.status === TicketStatus.COMPLETED
      ) {
        throw new Error(
          `Tiket berstatus ${ticket.status} tidak dapat diselesaikan oleh Mover.`,
        );
      }

      const activeInternalDos = ticket.deliveryOrders.filter(
        (order) =>
          order.deliveryMethod === DODeliveryMethod.INTERNAL_MOVER &&
          (order.status === DOStatus.PENDING || order.status === DOStatus.IN_TRANSIT),
      );

      const isAuthorizedForDo = (order: (typeof ticket.deliveryOrders)[number]) => {
        const assignedDoMover =
          mongoMoverByDoId.get(order.id) ||
          mongoMoverByPublicCode.get(order.publicCode) ||
          "";
        if (assignedDoMover) {
          return assignedDoMover === session.user.id;
        }
        if (ticket.moverAssigneeId === session.user.id) {
          return true;
        }
        if (
          order.driverName &&
          moverUser?.name &&
          order.driverName.trim().toLowerCase() === moverUser.name.trim().toLowerCase()
        ) {
          return true;
        }
        return false;
      };

      if (activeInternalDos.length > 0) {
        const targetDo = requestedPublicCode
          ? activeInternalDos.find((order) => order.publicCode === requestedPublicCode)
          : activeInternalDos.find(
              (order) =>
                order.status === DOStatus.IN_TRANSIT && isAuthorizedForDo(order),
            ) ?? activeInternalDos.find((order) => isAuthorizedForDo(order));

        if (!targetDo) {
          throw new Error(
            requestedPublicCode
              ? "Surat Jalan tidak ditemukan atau sudah selesai."
              : "Tidak ada Surat Jalan internal aktif yang ditugaskan kepada Anda.",
          );
        }

        if (!isAuthorizedForDo(targetDo)) {
          throw new Error("Anda tidak ditugaskan pada Surat Jalan ini.");
        }

        if (targetDo.vehicleId) {
          const vehicle = await transaction.vehicle.findUnique({
            where: { id: targetDo.vehicleId },
            select: {
              id: true,
              currentKilometer: true,
              odometerInitialized: true,
            },
          });

          if (vehicle) {
            const rawStart = options?.kilometerStart;
            const startKmDecimal =
              typeof rawStart === "number" && Number.isFinite(rawStart) && rawStart >= 0
                ? new Prisma.Decimal(rawStart).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
                : targetDo.departureKilometer !== null
                  ? decimalFromScaledInteger(targetDo.departureKilometer)
                  : vehicle.odometerInitialized
                    ? decimalFromScaledInteger(vehicle.currentKilometer)
                    : new Prisma.Decimal(0);

            const rawEnd = options?.kilometerEnd;
            let endKmDecimal = startKmDecimal;
            if (typeof rawEnd === "number" && Number.isFinite(rawEnd)) {
              if (rawEnd < 0) {
                throw new Error("Kilometer akhir tidak valid.");
              }
              endKmDecimal = new Prisma.Decimal(rawEnd).toDecimalPlaces(
                2,
                Prisma.Decimal.ROUND_HALF_UP,
              );
              if (endKmDecimal.lt(startKmDecimal)) {
                throw new Error(
                  "Kilometer akhir tidak boleh lebih kecil dari kilometer awal.",
                );
              }
            }

            const distanceDecimal = endKmDecimal
              .minus(startKmDecimal)
              .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
            const fuelLiterDecimal = distanceDecimal.gt(0)
              ? distanceDecimal
                  .div(VEHICLE_FUEL_EFFICIENCY_KM_PER_LITER)
                  .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
              : new Prisma.Decimal(0);

            const existingTripLog = await transaction.vehicleTripLog.findUnique({
              where: { deliveryOrderId: targetDo.id },
              select: { id: true },
            });
            if (!existingTripLog) {
              await transaction.vehicleTripLog.create({
                data: {
                  vehicleId: vehicle.id,
                  deliveryOrderId: targetDo.id,
                  projectId: ticket.projectId,
                  kilometerStart: scaledIntegerFromDecimal(startKmDecimal),
                  kilometerEnd: scaledIntegerFromDecimal(endKmDecimal),
                  distanceKm: scaledIntegerFromDecimal(distanceDecimal),
                  fuelLiter: scaledIntegerFromDecimal(fuelLiterDecimal),
                  fuelEfficiencyKmPerL: scaledIntegerFromDecimal(
                    VEHICLE_FUEL_EFFICIENCY_KM_PER_LITER,
                  ),
                  createdById: session.user.id,
                },
              });
            }

            const vehicleUpdates: Record<string, unknown> = { status: "AVAILABLE" };
            if (
              endKmDecimal.gt(decimalFromScaledInteger(vehicle.currentKilometer))
            ) {
              vehicleUpdates.currentKilometer = scaledIntegerFromDecimal(endKmDecimal);
              vehicleUpdates.odometerInitialized = true;
            }
            await transaction.vehicle.update({
              where: { id: vehicle.id },
              data: vehicleUpdates,
            });
          }
        }

        await transaction.deliveryOrderProof.create({
          data: {
            deliveryOrderId: targetDo.id,
            url: proofUrl,
          },
        });

        await transaction.deliveryOrder.update({
          where: { id: targetDo.id },
          data: {
            status: DOStatus.DELIVERED,
            deliveryReceiptUrl: proofUrl,
            ...(targetDo.arrivalPhotoUrl ? {} : { arrivalPhotoUrl: proofUrl }),
            ...(normalizedReceiverName ? { receiverName: normalizedReceiverName } : {}),
            receivedAt: new Date(),
            receivedById: session.user.id,
          },
        });

        await transaction.ticket.update({
          where: { id: ticket.id },
          data: {
            deliveryReceiptUrl: proofUrl,
            deliveryOrderReceiptUrl: proofUrl,
          },
        });

        const remainingDos = ticket.deliveryOrders.filter(
          (order) => order.id !== targetDo.id,
        );
        const hasRemainingInTransit = remainingDos.some(
          (order) => order.status === DOStatus.IN_TRANSIT,
        );
        const hasRemainingPending = remainingDos.some(
          (order) => order.status === DOStatus.PENDING,
        );
        const hasRemainingPendingItems = ticket.items.some(
          (item) =>
            item.categoryHint !== TicketCategoryHint.CONTRACT &&
            item.status === FulfillmentStatus.PENDING &&
            !item.doItemId,
        );

        const [unpaidPoCount, unpaidDspCount, ticketContractDeliveries] =
          await Promise.all([
            transaction.purchaseOrder.count({
              where: {
                ticketId: ticket.id,
                paidAt: null,
                status: { notIn: [POStatus.REJECTED, POStatus.CANCELLED] },
              },
            }),
            transaction.directStockPurchase.count({
              where: {
                ticketId: ticket.id,
                paidAt: null,
              },
            }),
            transaction.materialDelivery.findMany({
              where: { ticketId: ticket.id },
              select: {
                billingStatus: true,
                vendorInvoice: { select: { status: true } },
              },
            }),
          ]);
        const hasPendingContractItems = ticket.items.some(
          (item) =>
            item.categoryHint === TicketCategoryHint.CONTRACT &&
            item.status !== FulfillmentStatus.PROCESSED_TO_DO,
        );
        const hasUnsettledContractDelivery =
          ticketContractDeliveries.length > 0 &&
          ticketContractDeliveries.some(
            (delivery) =>
              delivery.billingStatus !== "BILLED" ||
              delivery.vendorInvoice?.status !== "PAID",
          );
        const hasUnsettledPayments =
          unpaidPoCount > 0 ||
          unpaidDspCount > 0 ||
          hasUnsettledContractDelivery;

        const completion =
          hasUnsettledPayments || hasPendingContractItems
            ? { statusChanged: false }
            : await syncTicketStatus(
                transaction,
                ticket.id,
                TicketStatus.COMPLETED,
              );

        if (!completion.statusChanged) {
          if (hasRemainingInTransit) {
            await syncTicketStatus(transaction, ticket.id, TicketStatus.IN_TRANSIT);
          } else if (hasRemainingPending) {
            await syncTicketStatus(
              transaction,
              ticket.id,
              TicketStatus.ASSIGNED_TO_MOVER,
            );
          } else if (hasRemainingPendingItems || hasPendingContractItems) {
            await syncTicketStatus(
              transaction,
              ticket.id,
              TicketStatus.PROCESSED_LOGISTIC,
            );
          } else if (hasUnsettledPayments) {
            await transaction.ticket.update({
              where: { id: ticket.id },
              data: {
                status: TicketStatus.WAITING_FINANCE_PAYMENT,
                fulfillmentStatus: TicketFulfillmentStatus.COMPLETED,
                updatedAt: new Date(),
              },
            });
          }
        }

        await transaction.ticketAuditLog.create({
          data: {
            id: randomUUID(),
            ticketId: ticket.id,
            userId: session.user.id,
            action: "MOVER_DELIVERED",
            notes: `${targetDo.doNumber} diselesaikan oleh Mover.${normalizedNotes ? ` Catatan: ${normalizedNotes}` : ""}`,
          },
        });

        if (ticket.requesterId) {
          await sendNotification({
            userId: ticket.requesterId,
            title: "Pengiriman Barang Tiba",
            message: `${ticket.ticketNumber} (${targetDo.doNumber}) telah diterima & diselesaikan oleh Mover.`,
            actionUrl: `/apps/tickets?openSheet=${encodeURIComponent(ticket.id)}`,
            type: NotificationType.INFO,
            database: transaction,
          });
        }
        if (targetDo.createdById && targetDo.createdById !== ticket.requesterId) {
          await sendNotification({
            userId: targetDo.createdById,
            title: "Surat Jalan Selesai Dikirim",
            message: `${ticket.ticketNumber} · ${targetDo.doNumber} telah diselesaikan oleh Mover.`,
            actionUrl: `/apps/logistics?openSheet=${encodeURIComponent(ticket.id)}`,
            type: NotificationType.INFO,
            database: transaction,
          });
        }

        updatedPublicCode = targetDo.publicCode;
      } else {
        if (ticket.deliveryOrders.length > 0) {
          throw new Error(
            "Tidak ada Surat Jalan internal Mover yang menunggu penyelesaian pada tiket ini.",
          );
        }

        if (ticket.moverAssigneeId !== session.user.id) {
          throw new Error("Anda tidak ditugaskan sebagai Mover untuk tiket ini.");
        }

        const hasUnfulfilledNonContract = ticket.items.some(
          (item) =>
            item.categoryHint !== TicketCategoryHint.CONTRACT &&
            item.status === FulfillmentStatus.PENDING &&
            !item.doItemId,
        );

        await transaction.ticket.update({
          where: { id: ticket.id },
          data: {
            deliveryReceiptUrl: proofUrl,
            status: hasUnfulfilledNonContract
              ? TicketStatus.PROCESSED_LOGISTIC
              : TicketStatus.COMPLETED,
            fulfillmentStatus: hasUnfulfilledNonContract
              ? TicketFulfillmentStatus.PARTIALLY_FULFILLED
              : TicketFulfillmentStatus.COMPLETED,
          },
        });

        await transaction.ticketAuditLog.create({
          data: {
            id: randomUUID(),
            ticketId: ticket.id,
            userId: session.user.id,
            action: "MOVER_DELIVERED",
            notes: `Pengiriman tiket diselesaikan oleh Mover.${normalizedNotes ? ` Catatan: ${normalizedNotes}` : ""}`,
          },
        });

        if (ticket.requesterId) {
          await sendNotification({
            userId: ticket.requesterId,
            title: "Pengiriman Tiket Selesai",
            message: `${ticket.ticketNumber} (${ticket.title}) telah diselesaikan oleh Mover.`,
            actionUrl: `/apps/tickets?openSheet=${encodeURIComponent(ticket.id)}`,
            type: NotificationType.INFO,
            database: transaction,
          });
        }
      }
    });

    if (normalizedNotes) {
      await Ticket.updateOne(
        { _id: normalizedTicketId },
        { $set: { moverDeliveryNotes: normalizedNotes } },
      ).catch(() => undefined);
    }
  } catch (error) {
    await removeTicketReceipt(proofUrl).catch(() => undefined);
    return actionFailure(
      error instanceof Error
        ? error.message
        : "Gagal menyelesaikan pengiriman Mover.",
    );
  }

  revalidatePath("/apps/tickets");
  revalidatePath("/apps/logistics");
  if (updatedPublicCode) {
    revalidatePath(`/d/${updatedPublicCode}`);
  }

  return {
    success: true,
    message: "Bukti pengiriman berhasil diunggah dan pengiriman diselesaikan.",
  };
}

async function transitionTicket({
  ticketId,
  expectedStatus,
  nextStatus,
  allowedRoles,
  action,
  notes,
  requesterOnly = false,
  notifications = [],
  directorApproval = false,
}: {
  ticketId: string;
  expectedStatus: TicketStatus | TicketStatus[];
  nextStatus: TicketStatus;
  allowedRoles: UserRole[] | null;
  action: string;
  notes: string;
  requesterOnly?: boolean;
  directorApproval?: boolean;
  notifications?: {
    roleTarget?: UserRole | UserRole[];
    userId?: string;
    title: string;
    message: string;
    actionUrl: string;
    type: NotificationType;
  }[];
}): Promise<TicketActionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return actionFailure("Silakan masuk untuk melanjutkan.");
  }
  if (allowedRoles && !allowedRoles.includes(session.user.role)) {
    return actionFailure("Role Anda tidak diizinkan melakukan aksi ini.");
  }

  try {
    await prisma.$transaction(async (transaction) => {
      const update = await transaction.ticket.updateMany({
        where: {
          id: ticketId,
          status: Array.isArray(expectedStatus)
            ? { in: expectedStatus }
            : expectedStatus,
          ...(requesterOnly ? { requesterId: session.user.id } : {}),
        },
        data: {
          status: nextStatus,
          ...(directorApproval ? { isApprovedByDirector: true } : {}),
          updatedAt: new Date(),
        },
      });

      if (update.count !== 1) {
        throw new Error("Tiket tidak ditemukan atau statusnya sudah berubah.");
      }

      await transaction.ticketAuditLog.create({
        data: {
          id: randomUUID(),
          ticketId,
          userId: session.user.id,
          action,
          notes,
        },
      });
      for (const notification of notifications) {
        await sendNotification({
          ...notification,
          database: transaction,
        });
      }
    });
  } catch (error) {
    console.error(`Ticket transition ${action} failed:`, error);
    return actionFailure(
      error instanceof Error && error.message.includes("statusnya sudah berubah")
        ? error.message
        : "Aksi gagal diproses. Muat ulang tiket dan coba kembali.",
    );
  }

  revalidatePath("/apps/tickets");
  revalidatePath("/apps/logistics");
  revalidatePath("/apps/project");
  revalidatePath("/apps/projects");
  revalidatePath("/apps/approvals");
  revalidatePath("/apps/finance");
  return { success: true, message: "Status tiket berhasil diperbarui." };
}

async function transitionWithReceipt({
  ticketId,
  file,
  role,
  expectedStatuses,
  nextStatus,
  receiptField,
  action,
  notes,
  requireMaterialPurchase,
  ticketType,
  transferDestination,
  notifications = [],
}: {
  ticketId: string;
  file: File;
  role: UserRole;
  expectedStatuses: TicketStatus[];
  nextStatus: TicketStatus;
  receiptField: "purchaseReceiptUrl" | "transferReceiptUrl" | "deliveryReceiptUrl";
  action: string;
  notes: string;
  requireMaterialPurchase: boolean;
  ticketType?: TicketType;
  transferDestination?: string;
  notifications?: {
    roleTarget: UserRole | UserRole[];
    title: string;
    message: string;
    actionUrl: string;
    type: NotificationType;
  }[];
}): Promise<TicketActionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return actionFailure("Silakan masuk untuk melanjutkan.");
  }
  if (session.user.role !== role) {
    return actionFailure("Role Anda tidak diizinkan melakukan aksi ini.");
  }
  if (!(file instanceof File)) {
    return actionFailure("Bukti file wajib diunggah.");
  }

  let transitionProjectId: string | null = null;
  try {
    const ticketBeforeUpload = await prisma.ticket.findUnique({
      where: { id: ticketId },
      select: { projectId: true },
    });
    transitionProjectId = ticketBeforeUpload?.projectId ?? null;
  } catch {
    transitionProjectId = null;
  }

  let receiptUrl: string;
  try {
    receiptUrl = await saveTicketReceipt(file, {
      projectId: transitionProjectId,
      kind:
        receiptField === "transferReceiptUrl"
          ? "BKT"
          : receiptField === "deliveryReceiptUrl"
            ? "SJN"
            : "BON",
      entityType: "Ticket",
      entityId: ticketId,
      ticketId,
      uploadedById: session.user.id,
    });
  } catch (error) {
    return actionFailure(
      error instanceof Error ? error.message : "File bukti gagal diproses.",
    );
  }

  try {
    await prisma.$transaction(async (transaction) => {
      await lockTicketFulfillment(transaction, ticketId);
      const relatedTicket = await transaction.ticket.findUnique({
        where: { id: ticketId },
        select: {
          type: true,
          projectId: true,
          purchaseOrders: {
            orderBy: { createdAt: "desc" },
            take: 1,
            select: {
              id: true,
              poNumber: true,
              status: true,
              paidAt: true,
              paymentReceiptUrl: true,
              transferDestination: true,
              vendorName: true,
              items: {
                orderBy: { id: "asc" },
                select: {
                  stockItemId: true,
                  itemName: true,
                  quantity: true,
                  unit: true,
                  unitPrice: true,
                },
              },
            },
          },
        },
      });
      if (!relatedTicket) {
        throw new Error("Tiket tidak ditemukan.");
      }
      const purchaseOrder = relatedTicket.purchaseOrders[0];
      if (relatedTicket.type === TicketType.MATERIAL && purchaseOrder) {
        if (receiptField === "transferReceiptUrl") {
          if (purchaseOrder.status !== POStatus.APPROVED) {
            throw new Error("PO belum disetujui Direktur.");
          }
          if (purchaseOrder.paidAt || purchaseOrder.paymentReceiptUrl) {
            throw new Error("PO ini sudah memiliki bukti pembayaran.");
          }
          const paidOrder = await transaction.purchaseOrder.updateMany({
            where: {
              id: purchaseOrder.id,
              status: POStatus.APPROVED,
              paidAt: null,
              paymentReceiptUrl: null,
            },
            data: {
              paidAt: new Date(),
              paymentReceiptUrl: receiptUrl,
              transferDestination,
            },
          });
          if (paidOrder.count !== 1) {
            throw new Error(
              "Status pembayaran PO berubah. Muat ulang dan coba kembali.",
            );
          }
          await receivePurchaseOrderStock(transaction, {
            purchaseOrderId: purchaseOrder.id,
            poNumber: purchaseOrder.poNumber,
            vendorName: purchaseOrder.vendorName,
            projectId: relatedTicket.projectId,
            receivedById: session.user.id,
            notes: `Penerimaan pembelian PO ${purchaseOrder.poNumber}; menunggu DO untuk pemenuhan tiket.`,
            items: purchaseOrder.items,
          });
        } else if (
          nextStatus === TicketStatus.COMPLETED &&
          (!purchaseOrder.paidAt ||
            !purchaseOrder.paymentReceiptUrl ||
            !purchaseOrder.transferDestination)
        ) {
          throw new Error(
            `PO #${purchaseOrder.poNumber} belum lunas atau belum memiliki bukti transfer Finance.`,
          );
        }
      }
      const update = await transaction.ticket.updateMany({
        where: {
          id: ticketId,
          status: { in: expectedStatuses },
          ...(ticketType ? { type: ticketType } : {}),
          ...(requireMaterialPurchase
            ? {
                OR: [
                  { type: { not: TicketType.MATERIAL } },
                  { purchaseReceiptUrl: { not: null } },
                ],
              }
            : {}),
        },
        data: {
          status: nextStatus,
          [receiptField]: receiptUrl,
          ...(transferDestination ? { transferDestination } : {}),
          updatedAt: new Date(),
        },
      });

      if (update.count !== 1) {
        throw new Error("Tiket tidak ditemukan atau statusnya sudah berubah.");
      }

      if (relatedTicket.type === TicketType.MATERIAL) {
        await syncTicketStatus(transaction, ticketId);
      }
      await transaction.ticketAuditLog.create({
        data: {
          id: randomUUID(),
          ticketId,
          userId: session.user.id,
          action,
          notes,
        },
      });
      for (const notification of notifications) {
        await sendNotification({
          ...notification,
          database: transaction,
        });
      }
    });
  } catch (error) {
    try {
      await removeTicketReceipt(receiptUrl);
    } catch (cleanupError) {
      console.error("Failed to remove an unreferenced ticket receipt:", cleanupError);
    }
    console.error(`Ticket transition ${action} failed:`, error);
    return actionFailure(
      error instanceof Error &&
        (error.message.includes("statusnya sudah berubah") ||
          error.message === "Tiket tidak ditemukan." ||
          error.message === "PO belum disetujui Direktur." ||
          error.message === "PO ini sudah memiliki bukti pembayaran." ||
          error.message.startsWith("Barang ") ||
          error.message.startsWith("PO tidak memiliki rincian") ||
          error.message.startsWith("PO #") ||
          error.message.startsWith("Status pembayaran PO"))
        ? error.message
        : "Aksi gagal diproses. Muat ulang tiket dan coba kembali.",
    );
  }

  revalidatePath("/apps/tickets");
  revalidatePath("/apps/project");
  revalidatePath("/apps/logistics");
  revalidatePath("/apps/logistics/stock");
  revalidatePath("/apps/finance");
  return {
    success: true,
    message:
      nextStatus === TicketStatus.PROCESSED_LOGISTIC
        ? "Pembayaran PO tercatat; barang masuk ke stok gudang dan siap diproses dengan DO."
        : "Bukti tersimpan dan status tiket diperbarui.",
  };
}
