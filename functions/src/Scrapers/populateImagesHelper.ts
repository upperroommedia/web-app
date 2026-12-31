import axios from '../providerSandbox/http';

import { logger } from 'firebase-functions/v2';
import { ImageType } from '@upperroom/shared/types/Image';
import { File, Bucket } from '@google-cloud/storage';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { readFile, rm } from 'fs/promises';
import os from 'os';
import path from 'path';
import { v4 } from 'uuid';
import { imageSize } from 'image-size';
import { firestoreAdminImagesConverter } from '../firestoreDataConverter';
import { Firestore } from 'firebase-admin/firestore';
import { SubsplashImage } from '../types/Subsplash';
import { ensureFirebaseDownloadUrl } from '../storageDownloadUrl';
import { publishImageVariants, retireReplacedVariants } from '../imageVariants';
import { extractStoragePathFromDownloadUrl } from '@upperroom/shared/shared/firebaseStorageUrls';

const getImageDimensions = async (file: File): Promise<{ width: number; height: number }> => {
  const tempFilePath = path.join(os.tmpdir(), v4());
  try {
    await file.download({ destination: tempFilePath });
    const { width, height } = imageSize(await readFile(tempFilePath));
    return { width: width || 0, height: height || 0 };
  } finally {
    await rm(tempFilePath, { force: true });
  }
};

const streamDataToStorage = async (stream: Readable, destinationFile: File): Promise<void> => {
  await pipeline(stream, destinationFile.createWriteStream());
};

 
async function populateImages(
  bucket: Bucket,
  imageIds: Set<string>,
  db: Firestore,
  subsplashImages: { image: SubsplashImage; imageName: string }[],
  firestoreImagesMap: Map<string, ImageType>
): Promise<void> {
  const firestoreImages = db.collection('images').withConverter(firestoreAdminImagesConverter);
  await Promise.all(
    subsplashImages.map(async ({ image, imageName }): Promise<void> => {
      const imageId = image.id;
      const firebaseImage = await firestoreImages.doc(imageId).withConverter(firestoreAdminImagesConverter).get();

      if (firebaseImage.exists) {
        const image = firebaseImage.data();
        const storagePath = image?.downloadLink
          ? extractStoragePathFromDownloadUrl(image.downloadLink, bucket.name)
          : null;
        if (!storagePath) {
          logger.warn(`Unable to resolve storage path for existing image ${imageId}; re-uploading metadata.`);
        }
        logger.log('storagePath', storagePath);
        const file = storagePath ? bucket.file(storagePath) : null;
        if (file && (await file.exists())[0]) {
          imageIds.add(file.name);
          logger.log(`${imageId} already exists, skipping download...`);
          if (image) {
            firestoreImagesMap.set(imageId, image);
          }
          return;
        }
      }
      let width = image.width;
      let height = image.height;
      const averageColorHex = image.average_color_hex;
      const vibrantColorHex = image.vibrant_color_hex;
      const contentType = image.content_type || 'image/jpeg';
      const type = image.type as ImageType['type'];
      // fetch image from subsplash
      logger.log(`Fetching ${type} image ${imageId} for ${imageName}`);
      const destinationFilePath = `speaker-images/${imageId}-${type}.${contentType.split('/')[1]}`;
      const file = bucket.file(destinationFilePath);
      const shouldUploadImage = !imageIds.has(destinationFilePath);
      if (shouldUploadImage) {
        imageIds.add(destinationFilePath);
        const response = await axios({
          method: 'GET',
          url: `https://images.subsplash.com/image.jpg?id=${imageId}`,
          responseType: 'stream',
        });
        // stream image to storage bucket
        logger.log(`Uploading ${type} ${contentType} ${width}x${height} image ${imageId} for ${imageName}`);
        await streamDataToStorage(response.data, file);
        logger.log(`Uploaded ${type} image ${imageId} for ${imageName}`);
      } else {
        logger.log(`Image: ${destinationFilePath} was already uploaded, skipping image...`);
      }
      // Getting dimensions if they don't exist in subslash request data
      if (!width || !height) {
        logger.log(`Getting dimensions for ${type} image ${imageId} for ${imageName}`);
        const dimensions = await getImageDimensions(file);
        width = dimensions.width;
        height = dimensions.height;
      }
      logger.log(`Dimensions ${width}x${height} for ${type} image ${imageId} for ${imageName}`);
      if (shouldUploadImage) {
        // get image dimensions if not provided
        // update storage metadata
        logger.log(`Updating metadata for ${destinationFilePath}`);
        await file.setMetadata({
          contentType: contentType,
          metadata: {
            width: width,
            height: height,
            ...(averageColorHex && { average_color_hex: averageColorHex }),
            ...(vibrantColorHex && { vibrant_color_hex: vibrantColorHex }),
          },
        });
      }

      // create firestore Image object
      const downloadUrl = await ensureFirebaseDownloadUrl(file);
      logger.log(`Download URL created for ${destinationFilePath}`);
      const finalImage: ImageType = {
        id: imageId,
        size: 'original',
        type: type,
        height: height,
        width: width,
        downloadLink: downloadUrl,
        dateAddedMillis: new Date().getTime(),
        name: `${imageName}-${type}.${contentType.split('/')[1]}`,
        subsplashId: imageId,
        ...(averageColorHex && { average_color_hex: averageColorHex }),
        ...(vibrantColorHex && { vibrant_color_hex: vibrantColorHex }),
      };
      if (shouldUploadImage) {
        await firestoreImages.doc(finalImage.id).set(finalImage, { merge: true });
        try {
          const [{ generation }] = await file.getMetadata();
          await retireReplacedVariants({
            firestore: db,
            bucket,
            path: destinationFilePath,
            generation: String(generation),
          });
          await publishImageVariants({
            bucket,
            imageId,
            path: destinationFilePath,
            stamp: finalImage.dateAddedMillis,
          });
        } catch {
          logger.warn(`Smaller copies of image ${imageId} were not stored; rerun the image variant batch.`);
        }
      }
      logger.log(`Created image object for ${type} image ${imageId} for ${imageName}`);
      firestoreImagesMap.set(imageId, finalImage);
    })
  );
}

export default populateImages;
