import Button from '@mui/material/Button';
import Alert from '@mui/material/Alert';
import { submitDurableIntent, getPendingCreationId, forgetPendingCreationId } from '../utils/durableJobs';
import { useDraftSave } from '../hooks/useDraftSave';
import EntityJobHistory from './jobs/EntityJobHistory';
import { listConverter } from '../types/List';
import TextField from '@mui/material/TextField';
import Select from '@mui/material/Select';
import { Dispatch, SetStateAction, useCallback, useEffect, useMemo, useState } from 'react';
import { ImageSizeType, ImageType, isImageType } from '../types/Image';
import ImageViewer from './ImageViewer';
import MenuItem from '@mui/material/MenuItem';
import Box from '@mui/material/Box';
import InputLabel from '@mui/material/InputLabel';
import FormControl from '@mui/material/FormControl';
import PopUp from './PopUp';
import CircularProgress from '@mui/material/CircularProgress';
import { createEmptyList, emptyList, List, ListType, OverflowBehavior } from '../types/List';

// Custom utility function to compare arrays of ImageType objects
const areImageArraysEqual = (arr1?: ImageType[], arr2?: ImageType[]): boolean => {
  if (!arr1 && !arr2) return true;
  if (!arr1 || !arr2) return false;
  if (arr1.length !== arr2.length) return false;

  // Sort both arrays by type and id for consistent comparison
  const sorted1 = [...arr1].sort((a, b) => `${a.type}-${a.id}`.localeCompare(`${b.type}-${b.id}`));
  const sorted2 = [...arr2].sort((a, b) => `${a.type}-${a.id}`.localeCompare(`${b.type}-${b.id}`));

  return sorted1.every((img1, index) => {
    const img2 = sorted2[index];
    return (
      img1.id === img2.id &&
      img1.type === img2.type &&
      img1.downloadLink === img2.downloadLink &&
      img1.name === img2.name
    );
  });
};

interface NewListPopupProps {
  newListPopup: boolean;
  setNewListPopup: Dispatch<SetStateAction<boolean>>;
  listArray: List[];
  setListArray?: Dispatch<SetStateAction<List[]>>;
  setSermonList?: Dispatch<SetStateAction<List[]>>;
  existingList?: List | undefined;
  listType?: ListType;
}

export const listTypeOptions: {
  [key in ListType]: string;
} = {
  [ListType.SERIES]: 'Series',
  [ListType.SPEAKER_LIST]: 'Speaker List',
  [ListType.TOPIC_LIST]: 'Topic',
  [ListType.CATEGORY_LIST]: 'Category',
  [ListType.LATEST]: 'Latest',
};

const NewListPopup = (props: NewListPopupProps) => {
  const { setListArray, setSermonList } = props;
  const [newList, setNewList] = useState<List>(
    props.existingList ? props.existingList : createEmptyList(props.listType || ListType.SERIES)
  );

  const [submitting, setSubmitting] = useState(false);
  const [submitErrorMessage, setSubmitErrorMessage] = useState('');
  const save = useDraftSave('lists', listConverter, (confirmed) => {
    setListArray?.((current) =>
      current.some((list) => list.id === confirmed.id)
        ? current.map((list) => (list.id === confirmed.id ? confirmed : list))
        : [confirmed, ...current]
    );
    setSermonList?.((current) =>
      current.some((list) => list.id === confirmed.id)
        ? current.map((list) => (list.id === confirmed.id ? confirmed : list))
        : [confirmed, ...current]
    );
    props.setNewListPopup(false);
    setUserHasTypedInList(false);
    setNewList(props.existingList ?? createEmptyList(props.listType || ListType.SERIES));
  });

  const overFlowBehaviorOptions: {
    [key in OverflowBehavior]: string;
  } = {
    [OverflowBehavior.ERROR]: 'Error',
    [OverflowBehavior.CREATENEWLIST]: 'Create New List',
    [OverflowBehavior.REMOVEOLDEST]: 'Remove Oldest',
  };
  const [userHasTypedInList, setUserHasTypedInList] = useState<boolean>(false);
  useEffect(() => {
    if (props.existingList && newList.id !== props.existingList.id) {
      queueMicrotask(() => {
        setNewList(props.existingList ?? emptyList);
      });
    }
  }, [props.existingList, newList]);

  const handleNewImage = useCallback(
    (image: ImageType | ImageSizeType) => {
      setNewList((oldList) => {
        // check if image is ImageType or ImageSizeType
        if (isImageType(image)) {
          const castedImage = image as ImageType;
          let newImages: ImageType[] = [];
          if (oldList.images.find((img) => img.type === castedImage.type)) {
            newImages = oldList.images.map((img) => (img.type === castedImage.type ? castedImage : img));
          } else {
            newImages = [...oldList.images, castedImage];
          }
          return {
            ...oldList,
            images: newImages,
          };
        } else {
          const imageSizeType = image as ImageSizeType;
          return {
            ...oldList,
            images: oldList.images.filter((img) => img.type !== imageSizeType),
          };
        }
      });
    },
    [setNewList]
  );

  const validationErrorMessage = useMemo(() => {
    if (submitting || !userHasTypedInList) {
      return '';
    }
    if (newList.name === '') {
      return 'List cannot be empty';
    }
    const lowerCaseListNames = props.listArray.map((list) => list.name.toLowerCase());
    if (newList.name && lowerCaseListNames.includes(newList.name.toLowerCase())) {
      return 'List already exists';
    }
    return '';
  }, [newList.name, props.listArray, submitting, userHasTypedInList]);

  const newListError = useMemo(
    () => ({
      error: submitErrorMessage.length > 0 || validationErrorMessage.length > 0,
      message: submitErrorMessage || validationErrorMessage,
    }),
    [submitErrorMessage, validationErrorMessage]
  );

  return (
    <PopUp
      title={props.existingList ? `Edit ${props.existingList.name}` : `Add new ${props.listType || 'list'}`}
      open={props.newListPopup}
      setOpen={(open) => {
        if (!submitting) props.setNewListPopup(open);
      }}
      onClose={() => {
        if (submitting) return;
        save.reset();
        setUserHasTypedInList(false);
        setSubmitErrorMessage('');
        setNewList(emptyList);
      }}
      disabled={submitting}
      button={
        save.refreshFailed ? (
          <Button variant="contained" onClick={save.retryRead}>
            Retry refresh
          </Button>
        ) : (
          <Button
            variant="contained"
            disabled={
              (props.listArray.map((list) => list.name.toLowerCase()).includes(newList.name.toLowerCase()) &&
                areImageArraysEqual(props.existingList?.images, newList.images)) ||
              newList.name === '' ||
              newList.images.length === 0 ||
              submitting ||
              save.busy
            }
            onClick={async () => {
              setSubmitting(true);
              setSubmitErrorMessage('');
              try {
                const kind = props.existingList ? 'list.update' : 'list.create';
                const payload = {
                  input: {
                    title: newList.name.trim(),
                    images: newList.images,
                    localList: {
                      name: newList.name.trim(),
                      images: newList.images,
                      type: newList.type,
                      overflowBehavior: newList.overflowBehavior,
                    },
                    ...(!props.existingList ? { skipSubsplash: true } : {}),
                  },
                };
                const entityId = props.existingList?.id || (await getPendingCreationId(kind, payload));

                const receipt = await submitDurableIntent({ kind, entity: { type: 'list', id: entityId }, payload });
                if (!props.existingList) await forgetPendingCreationId(kind, payload);
                save.record(entityId, receipt);
              } catch (error) {
                console.error(error);
                setSubmitErrorMessage(error instanceof Error ? error.message : 'Unable to submit list changes.');
              }
              setSubmitting(false);
            }}
          >
            {submitting ? (
              <>
                <CircularProgress size={16} sx={{ mr: 1 }} />
                Saving list…
              </>
            ) : save.busy ? (
              save.label
            ) : (
              'Submit'
            )}
          </Button>
        )
      }
    >
      <Box display="flex" padding="10px" justifyContent="center" flexDirection="column" gap={1}>
        {save.busy && (
          <Alert severity={save.warning ? 'warning' : 'info'} role="status">
            {save.message}
          </Alert>
        )}
        {save.queuedId && <EntityJobHistory entity={{ type: 'list', id: save.queuedId }} />}
        <TextField
          disabled={submitting || save.busy}
          value={newList.name}
          onChange={(e) => {
            setNewList((oldList) => {
              return { ...oldList, name: e.target.value };
            });
            if (!userHasTypedInList) {
              setUserHasTypedInList(true);
            }
            if (submitErrorMessage) {
              setSubmitErrorMessage('');
            }
          }}
          error={newListError.error}
          label={newListError.error ? newListError.message : 'Name'}
          sx={{ paddingBottom: '5px' }}
        />
        <FormControl fullWidth>
          <InputLabel id="overflow-behavior-select-label">Overflow Behavior</InputLabel>
          <Select
            disabled={submitting || save.busy}
            value={newList.overflowBehavior}
            label="Overflow Behavior"
            labelId="overflow-behavior-select-label"
            id="overflow-behavior-select"
            onChange={(e) => {
              setNewList((oldList) => ({ ...oldList, overflowBehavior: e.target.value as OverflowBehavior }));
            }}
          >
            {(Object.keys(OverflowBehavior) as Array<keyof typeof OverflowBehavior>).map((overflowBehavior) => {
              return (
                <MenuItem key={overflowBehavior} value={overflowBehavior}>
                  {overFlowBehaviorOptions[overflowBehavior]}
                </MenuItem>
              );
            })}
          </Select>
        </FormControl>
        {!props.listType && (
          <FormControl fullWidth>
            <InputLabel id="list-type-select-label" required>
              List Type
            </InputLabel>
            <Select
              disabled={submitting || save.busy}
              value={newList.type}
              label="List Type"
              labelId="list-type-select-label"
              id="list-type-select"
              onChange={(e) => {
                setNewList((oldList) => ({ ...oldList, type: e.target.value as ListType }));
              }}
            >
              {(Object.values(ListType) as Array<ListType>).map((listType) => {
                if (listType !== ListType.LATEST) {
                  return (
                    <MenuItem key={listType} value={listType}>
                      {listTypeOptions[listType]}
                    </MenuItem>
                  );
                }
                return null;
              })}
            </Select>
          </FormControl>
        )}
        <div inert={submitting || save.busy}>
          <ImageViewer images={newList.images} newImageCallback={handleNewImage} vertical={false} />
        </div>
      </Box>
    </PopUp>
  );
};

export default NewListPopup;
