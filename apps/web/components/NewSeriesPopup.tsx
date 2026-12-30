/**
 * NewSeriesPopup: Modal for creating a new media series
 * - Creates series in Firestore only (no Subsplash until publish)
 * - Sets ownerId to current user
 * - Supports name, summary, and images
 */
import Button from '@mui/material/Button';
import TextField from '@mui/material/TextField';
import Box from '@mui/material/Box';
import CircularProgress from '@mui/material/CircularProgress';
import Alert from '@mui/material/Alert';
import { Dispatch, SetStateAction, useCallback, useEffect, useRef, useState } from 'react';
import { ImageSizeType, ImageType, isImageType } from '../types/Image';
import ImageViewer from './ImageViewer';
import PopUp from './PopUp';
import useAuth from '../context/user/UserContext';
import { submitDurableIntent, getPendingCreationId, forgetPendingCreationId } from '../utils/durableJobs';
import { useDraftSave } from '../hooks/useDraftSave';
import EntityJobHistory from './jobs/EntityJobHistory';
import { Series, seriesConverter } from '../types/Series';
import { useTheme } from '@mui/material/styles';
import useMediaQuery from '@mui/material/useMediaQuery';

interface NewSeriesPopupProps {
  open: boolean;
  setOpen: Dispatch<SetStateAction<boolean>>;
  onSeriesCreated?: (series: Series) => void;
  existingSeries?: Series; // For editing existing series
}

const NewSeriesPopup = (props: NewSeriesPopupProps) => {
  const { user } = useAuth();
  const { onSeriesCreated } = props;
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down('sm'));
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const [formData, setFormData] = useState<{
    name: string;
    summary: string;
    images: ImageType[];
  }>({
    name: props.existingSeries?.name ?? '',
    summary: props.existingSeries?.summary ?? '',
    images: props.existingSeries?.images ?? [],
  });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = useDraftSave('series', seriesConverter, (confirmed) => {
    onSeriesCreated?.(confirmed);
    props.setOpen(false);
  });

  // Reset form when existing series changes
  useEffect(() => {
    if (props.existingSeries) {
      queueMicrotask(() => {
        setFormData({
          name: props.existingSeries?.name ?? '',
          summary: props.existingSeries?.summary ?? '',
          images: props.existingSeries?.images ?? [],
        });
      });
    }
  }, [props.existingSeries]);

  useEffect(() => {
    if (!props.open) return;
    const focusTimer = window.setTimeout(() => {
      nameInputRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(focusTimer);
  }, [props.open]);

  const handleImageChange = useCallback((image: ImageType | ImageSizeType) => {
    setFormData((prev) => {
      if (isImageType(image)) {
        const castedImage = image as ImageType;
        let newImages: ImageType[];
        if (prev.images.find((img) => img.type === castedImage.type)) {
          newImages = prev.images.map((img) => (img.type === castedImage.type ? castedImage : img));
        } else {
          newImages = [...prev.images, castedImage];
        }
        return { ...prev, images: newImages };
      } else {
        const imageSizeType = image as ImageSizeType;
        return {
          ...prev,
          images: prev.images.filter((img) => img.type !== imageSizeType),
        };
      }
    });
  }, []);

  const handleSubmit = async () => {
    if (!user) {
      setError('You must be logged in to create a series');
      return;
    }

    if (!formData.name.trim()) {
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      const kind = props.existingSeries ? 'series.update' : 'series.create';
      const payload = {
        input: {
          title: formData.name.trim(),
          summary: formData.summary.trim() || null,
          images: formData.images,
          ...(!props.existingSeries ? { skipSubsplash: true } : {}),
        },
      };
      const entityId = props.existingSeries?.id || (await getPendingCreationId(kind, payload));

      const receipt = await submitDurableIntent({
        kind,
        entity: { type: 'series', id: entityId },
        payload,
      });
      if (!props.existingSeries) await forgetPendingCreationId(kind, payload);
      save.record(entityId, receipt);
    } catch (err: unknown) {
      console.error('Error saving series:', err);
      const message = err instanceof Error ? err.message : 'An unexpected error occurred';
      setError(message);
    }

    setSubmitting(false);
  };

  const handleClose = () => {
    save.reset();
    // Reset to existing series data if editing, otherwise clear form
    if (props.existingSeries) {
      setFormData({
        name: props.existingSeries.name,
        summary: props.existingSeries.summary ?? '',
        images: props.existingSeries.images,
      });
    } else {
      setFormData({
        name: '',
        summary: '',
        images: [],
      });
    }
    setError(null);
  };

  const nameError = formData.name.trim() ? null : 'Name is required';
  const hasWideImage = formData.images.some((image) => image.type === 'wide');
  const hasBannerImage = formData.images.some((image) => image.type === 'banner');
  const missingRequiredImages = [!hasWideImage ? 'wide' : null, !hasBannerImage ? 'banner' : null].filter(
    (value): value is 'wide' | 'banner' => value !== null
  );
  const isValid = formData.name.trim() !== '' && missingRequiredImages.length === 0;

  return (
    <PopUp
      title={props.existingSeries ? `Edit ${props.existingSeries.name}` : 'Create New Series'}
      open={props.open}
      setOpen={(open) => {
        if (!submitting) props.setOpen(open);
      }}
      onClose={() => {
        if (!submitting) handleClose();
      }}
      dialogProps={{ fullWidth: true, maxWidth: 'lg', fullScreen: isMobile }}
      disabled={submitting}
      button={
        save.refreshFailed ? (
          <Button variant="contained" onClick={save.retryRead}>
            Retry refresh
          </Button>
        ) : (
          <Button variant="contained" disabled={!isValid || submitting || save.busy} onClick={handleSubmit}>
            {submitting ? (
              <>
                <CircularProgress size={16} sx={{ mr: 1 }} />
                Saving series…
              </>
            ) : save.busy ? (
              save.label
            ) : props.existingSeries ? (
              'Save Changes'
            ) : (
              'Create Series'
            )}
          </Button>
        )
      }
    >
      <Box
        display="flex"
        padding={{ xs: '4px', sm: '12px', md: '16px' }}
        justifyContent="center"
        flexDirection="column"
        gap={2.5}
      >
        {save.busy && (
          <Alert severity={save.warning ? 'warning' : 'info'} role="status">
            {save.message}
          </Alert>
        )}
        {save.queuedId && <EntityJobHistory entity={{ type: 'series', id: save.queuedId }} />}
        {error && (
          <Alert severity="error" onClose={() => setError(null)}>
            {error}
          </Alert>
        )}
        <TextField
          disabled={submitting || save.busy}
          autoFocus
          inputRef={nameInputRef}
          value={formData.name}
          onChange={(e) => setFormData((prev) => ({ ...prev, name: e.target.value }))}
          error={!!nameError && formData.name !== ''}
          label="Name"
          required
          helperText={nameError && formData.name !== '' ? nameError : 'The series title'}
        />

        <TextField
          value={formData.summary}
          onChange={(e) => setFormData((prev) => ({ ...prev, summary: e.target.value }))}
          disabled={submitting || save.busy}
          label="Summary"
          multiline
          rows={3}
          helperText="Optional description of the series"
        />

        <Box inert={submitting || save.busy}>
          <ImageViewer
            images={formData.images}
            newImageCallback={handleImageChange}
            vertical={false}
            requiredTypes={['wide', 'banner']}
          />
        </Box>
      </Box>
    </PopUp>
  );
};

export default NewSeriesPopup;
