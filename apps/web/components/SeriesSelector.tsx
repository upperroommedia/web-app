import deferred from './deferred';
/**
 * SeriesSelector: Single-select autocomplete for choosing a media series
 * - Users can only see series they own
 * - Admins can see all series (with owner indicated)
 * - Includes button to create new series
 * - Links to series details page for selected series
 */
import TextField from '@mui/material/TextField';
import ListItem from '@mui/material/ListItem';
import Autocomplete from '@mui/material/Autocomplete';
import InputAdornment from '@mui/material/InputAdornment';
import { FunctionComponent, Dispatch, SetStateAction, useState, useEffect, memo } from 'react';
import AvatarWithDefaultImage from './AvatarWithDefaultImage';
import Box from '@mui/material/Box';
import IconButton from '@mui/material/IconButton';
import Typography from '@mui/material/Typography';
import Tooltip from '@mui/material/Tooltip';
import firestore, {
  query,
  collection,
  onSnapshot,
  where,
  limit,
  orderBy,
  QueryConstraint,
} from '../firebase/firestore';
import AddIcon from '@mui/icons-material/Add';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import { Series, seriesConverter } from '../types/Series';
import useAuth from '../context/user/UserContext';
import Link from '../routing/Link';

const NewSeriesPopup = deferred(() => import('./NewSeriesPopup'));

interface SeriesSelectorProps {
  selectedSeries: Series | null;
  setSelectedSeries: Dispatch<SetStateAction<Series | null>>;
  disabled?: boolean;
  required?: boolean;
  error?: boolean;
  helperText?: string;
}

const SeriesSelector: FunctionComponent<SeriesSelectorProps> = (props) => {
  const { user } = useAuth();
  const [newSeriesPopup, setNewSeriesPopup] = useState<boolean>(false);
  const [allSeriesArray, setAllSeriesArray] = useState<Series[]>([]);
  const [inputValue, setInputValue] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(false);

  const isAdmin = user?.isAdmin() ?? false;

  const uid = user?.uid;
  // One live, owner-scoped window, independent of search text. A save from another
  // screen can become an option without replacing the user's current selection.
  useEffect(() => {
    setAllSeriesArray([]);
    if (!uid) return;
    setLoading(true);
    const constraints: QueryConstraint[] = [limit(10), orderBy('updatedAt', 'desc')];
    if (!isAdmin) constraints.push(where('ownerId', '==', uid));
    const recent = query(collection(firestore, 'series'), ...constraints).withConverter(seriesConverter);
    return onSnapshot(
      recent,
      (snapshot) => {
        setAllSeriesArray(snapshot.docs.map((item) => item.data()));
        setLoading(false);
      },
      () => {
        setAllSeriesArray([]);
        setLoading(false);
      }
    );
  }, [uid, isAdmin]);

  // Add newly created series to the list and select it
  const handleSeriesCreated = (newSeries: Series) => {
    setAllSeriesArray((prev) => [newSeries, ...prev.filter((item) => item.id !== newSeries.id)]);
    props.setSelectedSeries(newSeries);
  };

  return (
    <>
      <Box display="flex" gap={1} width={1} alignItems="center">
        <Autocomplete
          fullWidth
          value={props.selectedSeries}
          loading={loading}
          disabled={props.disabled}
          onChange={(_, newValue) => {
            props.setSelectedSeries(newValue);
          }}
          inputValue={inputValue}
          onInputChange={(_, newInputValue) => {
            setInputValue(newInputValue);
          }}
          id="series-selector-input"
          options={allSeriesArray}
          getOptionLabel={(option: Series) => option.name}
          isOptionEqualToValue={(option, value) => option.id === value.id}
          renderOption={(renderProps, option: Series) => (
            <ListItem {...renderProps} key={option.id}>
              <AvatarWithDefaultImage
                defaultImageURL="/sermon_default.png"
                altName={option.name}
                width={30}
                height={30}
                image={option.images?.find((image) => image.type === 'square')}
                borderRadius={5}
                sx={{ marginRight: '15px' }}
              />
              <Box display="flex" flexDirection="column" flex={1}>
                <Typography variant="body1">{option.name}</Typography>
                {isAdmin && option.ownerId !== user?.uid && (
                  <Typography variant="caption" color="text.secondary">
                    {option.subsplashId ? 'Published' : 'Draft'} • Owner: {option.ownerId.slice(0, 8)}...
                  </Typography>
                )}
                {(!isAdmin || option.ownerId === user?.uid) && (
                  <Typography variant="caption" color="text.secondary">
                    {option.subsplashId ? 'Published' : 'Draft'} • {option.itemCount} items
                  </Typography>
                )}
              </Box>
            </ListItem>
          )}
          renderInput={(params) => (
            <TextField
              {...params}
              label="Series"
              placeholder="Select a series..."
              required={props.required}
              error={props.error}
              helperText={props.helperText}
              InputProps={{
                ...params.InputProps,
                startAdornment: props.selectedSeries ? (
                  <InputAdornment position="start">
                    <AvatarWithDefaultImage
                      defaultImageURL="/sermon_default.png"
                      altName={props.selectedSeries.name}
                      width={30}
                      height={30}
                      image={props.selectedSeries.images?.find((image) => image.type === 'square')}
                      borderRadius={5}
                    />
                  </InputAdornment>
                ) : null,
              }}
            />
          )}
        />

        {/* Link to series details page if a series is selected */}
        {props.selectedSeries && user?.canPublish() && (
          <Tooltip title="View series details">
            <Link href={`/admin/series/${props.selectedSeries.id}`} target="_blank">
              <IconButton size="small" sx={{ flexShrink: 0 }}>
                <OpenInNewIcon />
              </IconButton>
            </Link>
          </Tooltip>
        )}

        {/* Add new series button */}
        {user?.canPublish() && (
          <Tooltip title="Create new series">
            <Box component="span" sx={{ display: 'inline-flex', flexShrink: 0 }}>
              <IconButton
                size="small"
                aria-label="Create new series"
                onClick={() => setNewSeriesPopup(true)}
                disabled={props.disabled}
              >
                <AddIcon />
              </IconButton>
            </Box>
          </Tooltip>
        )}
      </Box>

      {newSeriesPopup && (
        <NewSeriesPopup open={newSeriesPopup} setOpen={setNewSeriesPopup} onSeriesCreated={handleSeriesCreated} />
      )}
    </>
  );
};

export default memo(SeriesSelector);
